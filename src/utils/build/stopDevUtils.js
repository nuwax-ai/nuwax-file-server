import { ValidationError, ProcessError } from "../error/errorHandler.js";
import {
  killProcess,
  getRunningProcess,
  waitForProcessStop,
} from "./processManager.js";
import { log, getLogDir } from "../log/logUtils.js";
import logCacheManager from "../log/logCacheManager.js";
import portPool from "../buildArg/portPool.js";
import fs from "fs";
import path from "path";
import { execSync } from "child_process";
import {
  assertSafeSegment,
  resolveProjectPath,
  extractIsolationContext,
  shouldUseIsolationPath,
} from "../common/projectPathUtils.js";



/**
 * 运行表登记的 pid 是否仍可信：进程必须存在，且其启动时间与登记的 startedAt 吻合（±10s）。
 * dev 进程自行退出时 processManager 的 exit 回调只记日志、不清运行表，若 pid 此后被系统复用，
 * 直接采信会向无关进程（组）发信号；按 ps 的 etime 反推启动时间与登记值比对即可识别复用
 * （复用进程的启动时间必然晚于原进程的登记时间）。
 * ps 不可用时（如 Windows）返回 false：此时无法验证 pid 归属，运行表 pid 不采信；下方的路径扫描同样
 * 依赖 ps 也会跳过，最终返回空数组——与改动前一致（改动前 ps 抛错同样返回空），且 dev 进程以
 * spawn("sh") 启动，Windows 上运行表本就始终为空。
 * @param {number} pidNum 已校验为正整数的 pid
 * @param {unknown} startedAt 运行表登记的启动时间戳（ms）
 * @returns {boolean}
 */
function isRegistryPidTrusted(pidNum, startedAt) {
  let etime;
  try {
    etime = execSync(`ps -p ${pidNum} -o etime=`, { encoding: "utf8" }).trim();
  } catch (_) {
    return false;
  }
  // etime 形如 [[DD-]HH:]MM:SS
  const m = etime.match(/^(?:(\d+)-)?(?:(\d+):)?(\d+):(\d+)$/);
  if (!m) return false;
  const secs = (Number(m[1]) || 0) * 86400 + (Number(m[2]) || 0) * 3600 + Number(m[3]) * 60 + Number(m[4]);
  const startedAtNum = Number(startedAt);
  if (!Number.isFinite(startedAtNum) || startedAtNum <= 0) return true; // 无登记时间则仅校验存在
  const procStart = Date.now() - secs * 1000;
  return Math.abs(procStart - startedAtNum) <= 10_000;
}

/**
 * 按项目检索开发服务器进程 PID。
 *
 * 匹配锚点只能用"该项目独有"的特征，绝不能用 projectId 子串：此前按 "/" + projectId 做
 * includes 匹配，projectId 传 "bin"/"sh"/"lib" 即可命中宿主机上几乎全部进程并被逐一 kill（DoS）。
 * 这里取两者的并集：
 *   1. 运行表 runningDevProcesses 登记的 pid（start-dev 时写入，最权威；服务进程重启后丢失），
 *      并入前经 isRegistryPidTrusted 校验，防止 dev 进程退出后 pid 被复用而误杀
 *   2. 系统进程表中命令行含该项目的**绝对目录**（{PROJECT_SOURCE_DIR}/[tenant/][space/]projectId/）的进程
 *      —— 生产环境 dev 进程从 .../{projectId}/node_modules/ 启动，命令行带完整路径；与原 "/" + projectId
 *      子串匹配同样能在服务进程重启后找回 detached 的残留 dev 进程，但锚定到完整绝对路径，不会误伤他人
 *      （不按端口池端口匹配：端口池与运行表同为内存态、同在 start-dev 写入，重启后一起丢失，运行表有
 *      条目时它只是冗余；而端口被 release 后再分配给其他项目时，"--port N" 会把旧项目的残留一并杀掉）
 * 两者都拿不到时返回空数组，不再回退到任何模糊子串匹配。
 * @param {string} projectId 项目ID
 * @param {Object} [req] 请求对象（用于提取隔离上下文，拼出带隔离的绝对项目路径候选）
 * @returns {number[]}
 */
function findPidsByProjectId(projectId, req) {
  const pids = new Set();

  // 1. 运行表登记的 pid（校验启动时间，排除 pid 复用）
  const info = getRunningProcess(projectId);
  if (info && Number.isFinite(Number(info.pid)) && Number(info.pid) > 0) {
    const registryPid = Number(info.pid);
    if (isRegistryPidTrusted(registryPid, info.startedAt)) {
      pids.add(registryPid);
    } else {
      log(projectId, "WARN", "Registry pid looks stale (process gone or pid reused), ignoring", {
        pid: registryPid,
        startedAt: info.startedAt,
      });
    }
  }

  // ps 不可用（如 Windows）：路径扫描无法进行，返回已通过校验的运行表 pid（此时为空集，见 isRegistryPidTrusted 说明）
  let psLines;
  try {
    psLines = execSync("ps -Ao pid,command -ww", { encoding: "utf8" }).split("\n");
  } catch (_) {
    return Array.from(pids);
  }

  // 2. 绝对项目目录候选：不带隔离 + 带请求中的隔离上下文（start/stop 两侧是否带隔离可能不一致，两种都试）
  const needles = [];
  const pathCandidates = new Set([resolveProjectPath(projectId)]);
  try {
    const iso = extractIsolationContext({ ...(req?.body || {}), ...(req?.query || {}) });
    if (shouldUseIsolationPath(iso)) {
      pathCandidates.add(resolveProjectPath(projectId, iso));
    }
  } catch (_) {
    // 隔离参数非法时只用不带隔离的候选
  }
  for (const dir of pathCandidates) {
    needles.push(dir + path.sep);
  }

  // 命中任一锚点即收集（排除 server 自身进程）
  for (const line of psLines) {
    if (!line) continue;
    if (needles.some((n) => line.includes(n))) {
      const trimmed = line.trim();
      const firstSpace = trimmed.indexOf(" ");
      const pidNum = Number(firstSpace > 0 ? trimmed.slice(0, firstSpace) : trimmed);
      if (Number.isFinite(pidNum) && pidNum > 0 && pidNum !== process.pid) {
        pids.add(pidNum);
      }
    }
  }

  return Array.from(pids);
}

/**
 * 停止开发服务器
 * @param {Object} req 请求对象
 * @param {string} projectId 项目ID
 * @param {number|string} pid 进程ID（可选，如果不提供会从运行表中获取）
 * @param {Object} options 选项
 * @param {boolean} options.strict 是否严格模式，严格模式下停止失败会抛出异常
 * @param {boolean} options.waitForStop 是否等待进程完全停止
 * @returns {Promise<Object>} 停止结果
 *
 * 功能说明：
 * 1. 确定要停止的进程ID
 * 2. 停止进程
 * 3. 等待进程完全停止（可选）
 * 4. 清理项目下的所有临时日志文件（dev-temp-*.log）
 */
async function stopDevServerByPid(req, projectId, pid, options = {}) {
  const { strict = true, waitForStop = false } = options;

  log(projectId, "INFO", "Start stopping development server", {
    projectId,
    pid,
    strict,
    waitForStop,
    requestId: req.requestId,
  });

  let pidToKill = null;
  let existingProcess = null;

  // 1. 确定要停止的进程ID
  if (pid !== undefined && pid !== null) {
    const pidNum = Number(pid);
    if (Number.isFinite(pidNum)) {
      pidToKill = pidNum;
      log(projectId, "INFO", "Stop development server using incoming pid", {
        projectId,
        pid: pidToKill,
        requestId: req.requestId,
      });
    } else {
      log(projectId, "WARN", "Incoming pid is invalid", {
        projectId,
        invalidPid: pid,
        requestId: req.requestId,
      });

      if (strict) {
        throw new ValidationError("Process ID is invalid", { field: "pid", value: pid });
      }
    }
  }

  // 如果传入的pid无效或未提供，从运行表中获取
  if (!pidToKill) {
    existingProcess = getRunningProcess(projectId);
    if (existingProcess) {
      pidToKill = existingProcess.pid;
      log(projectId, "INFO", "Get pid to stop development server from running table", {
        projectId,
        pid: pidToKill,
        requestId: req.requestId,
      });
    } else {
      log(projectId, "INFO", "No development server process found to stop", {
        projectId,
        requestId: req.requestId,
      });

      if (strict) {
        throw new ProcessError("No running development server process found", { projectId });
      }

      // 即使未找到进程，也尝试释放端口（可能进程已意外退出）
      portPool.release(String(projectId));
      log(projectId, "INFO", "Port released (process not running)", {
        projectId,
        requestId: req.requestId,
      });

      return {
        success: true,
        message: "No running process found",
        projectId,
        pid: null,
      };
    }
  }

  // 2. 停止进程
  const killed = await killProcess(projectId, pidToKill);

  if (killed) {
    log(projectId, "INFO", "Development server stopped", {
      projectId,
      pid: pidToKill,
      requestId: req.requestId,
    });
  } else {
    log(projectId, "WARN", "Failed to stop development server", {
      projectId,
      pid: pidToKill,
      requestId: req.requestId,
    });

    if (strict) {
      throw new ProcessError("Failed to stop process", { projectId, pid: pidToKill });
    }
  }

  // 3. 等待进程完全停止（可选）
  if (waitForStop && killed) {
    const { stopped, attempts } = await waitForProcessStop(
      projectId,
      pidToKill
    );

    if (!stopped) {
      log(projectId, "WARN", "Process stop timeout", {
        projectId,
        pid: pidToKill,
        attempts,
        requestId: req.requestId,
      });

      if (strict) {
        throw new ProcessError("Process stop timeout", {
          projectId,
          pid: pidToKill,
          attempts,
        });
      }
    } else {
      log(projectId, "INFO", "Process confirmed stopped", {
        projectId,
        pid: pidToKill,
        attempts,
        requestId: req.requestId,
      });
    }
  }

  // 4. 清理项目下的所有临时日志文件
  try {
    const logDir = getLogDir(projectId);
    if (fs.existsSync(logDir)) {
      const files = fs.readdirSync(logDir);
      const tempFiles = files.filter(
        (file) => file.startsWith("dev-temp-") && file.endsWith(".log")
      );

      if (tempFiles.length > 0) {
        let deletedCount = 0;
        for (const tempFile of tempFiles) {
          try {
            const tempFilePath = path.join(logDir, tempFile);
            fs.unlinkSync(tempFilePath);
            deletedCount++;
          } catch (err) {
            log(projectId, "WARN", "Failed to delete temporary log file", {
              projectId,
              tempFile,
              error: err.message,
              requestId: req.requestId,
            });
          }
        }

        log(projectId, "INFO", "Temporary log file cleanup completed", {
          projectId,
          deletedCount,
          totalTempFiles: tempFiles.length,
          requestId: req.requestId,
        });
      }
    }
  } catch (err) {
    log(projectId, "WARN", "Error cleaning temporary log files", {
      projectId,
      error: err.message,
      requestId: req.requestId,
    });
  }

  // 5. 删除该项目的日志缓存
  try {
    if (logCacheManager.isEnabled()) {
      logCacheManager.delete(projectId);
      log(projectId, "INFO", "Log cache cleaned", {
        projectId,
        requestId: req.requestId,
      });
    }
  } catch (err) {
    log(projectId, "WARN", "Error cleaning log cache", {
      projectId,
      error: err.message,
      requestId: req.requestId,
    });
  }

  // 6. 停止成功后释放端口
  if (killed) {
    portPool.release(String(projectId));
    log(projectId, "INFO", "Port released", {
      projectId,
      requestId: req.requestId,
    });
  }

  return {
    success: true,
    message: killed ? "Stopped" : "Failed to stop but continue execution",
    projectId,
    pid: pidToKill,
  };
}

async function stopDevServerByProjectId(req, projectId, options = {}) {
  const { strict = true, waitForStop = false } = options;

  // projectId 先按单段名校验并取 trim 后的值，下游 resolveProjectPath / 端口池 / 日志目录统一用同一个口径
  projectId = assertSafeSegment(projectId, "projectId");

  log(projectId, "INFO", "Start stopping development server(stop all by projectId)", {
    projectId,
    strict,
    waitForStop,
    requestId: req.requestId,
  });

  // 忽略传入的 pid，按 projectId 通过运行表 / 端口 / 绝对项目路径检索
  const uniquePids = findPidsByProjectId(projectId, req);
  const candidates = uniquePids.map((pid) => ({ pid }));

  if (!candidates || candidates.length === 0) {
    log(projectId, "INFO", "No development server process found to stop", {
      projectId,
      requestId: req.requestId,
    });

    // if (strict) {
    //   throw new ProcessError("未找到运行中的开发服务器进程", { projectId });
    // }

    // 即使未找到进程，也尝试释放端口（可能进程已意外退出）
    portPool.release(String(projectId));
    log(projectId, "INFO", "Port released (process not running)", {
      projectId,
      requestId: req.requestId,
    });

    return {
      success: true,
      message: "No running process found",
      projectId,
      pid: null,
    };
  }

  const results = [];

  for (const thePid of uniquePids) {
    const killed = await killProcess(projectId, thePid);
    results.push({ pid: thePid, killed });

    if (waitForStop && killed) {
      const { stopped, attempts } = await waitForProcessStop(projectId, thePid);
      log(projectId, stopped ? "INFO" : "WARN", stopped ? "Process confirmed stopped" : "Process stop timeout", {
        projectId,
        pid: thePid,
        attempts,
        requestId: req.requestId,
      });

      if (!stopped && strict) {
        throw new ProcessError("Process stop timeout", {
          projectId,
          pid: thePid,
          attempts,
        });
      }
    } else if (!killed && strict) {
      throw new ProcessError("Failed to stop process", { projectId, pid: thePid });
    }
  }

  // 清理项目下的所有临时日志文件
  try {
    const logDir = getLogDir(projectId);
    if (fs.existsSync(logDir)) {
      const files = fs.readdirSync(logDir);
      const tempFiles = files.filter(
        (file) => file.startsWith("dev-temp-") && file.endsWith(".log")
      );

      if (tempFiles.length > 0) {
        let deletedCount = 0;
        for (const tempFile of tempFiles) {
          try {
            const tempFilePath = path.join(logDir, tempFile);
            fs.unlinkSync(tempFilePath);
            deletedCount++;
          } catch (err) {
            log(projectId, "WARN", "Failed to delete temporary log file", {
              projectId,
              tempFile,
              error: err.message,
              requestId: req.requestId,
            });
          }
        }

        log(projectId, "INFO", "Temporary log file cleanup completed", {
          projectId,
          deletedCount,
          totalTempFiles: tempFiles.length,
          requestId: req.requestId,
        });
      }
    }
  } catch (err) {
    log(projectId, "WARN", "Error cleaning temporary log files", {
      projectId,
      error: err.message,
      requestId: req.requestId,
    });
  }

  // 删除该项目的日志缓存
  try {
    if (logCacheManager.isEnabled()) {
      logCacheManager.delete(projectId);
      log(projectId, "INFO", "Log cache cleaned", {
        projectId,
        requestId: req.requestId,
      });
    }
  } catch (err) {
    log(projectId, "WARN", "Error cleaning log cache", {
      projectId,
      error: err.message,
      requestId: req.requestId,
    });
  }

  const allKilled = results.every((r) => r.killed === true);
  
  // 停止成功后释放端口
  if (allKilled && results.length > 0) {
    portPool.release(String(projectId));
    log(projectId, "INFO", "Port released", {
      projectId,
      requestId: req.requestId,
    });
  }
  
  return {
    success: true,
    message: allKilled ? "Stopped" : "Partially stopped but continue execution",
    projectId,
    pid: null,
    killedPids: results,
  };
}


async function stopDevServer(req, projectId, pid, options = {}) {
  return await stopDevServerByProjectId(req, projectId, options);
}

export { stopDevServer };
