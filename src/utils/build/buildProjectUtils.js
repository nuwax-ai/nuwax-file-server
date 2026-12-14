import spawn from "cross-spawn";
import path from "path";
import fs from "fs";
import { log, logBuild } from "../log/logUtils.js";
import BuildErrorParser from "../error/buildErrorParser.js";
import config from "../../appConfig/index.js";
import {
  BusinessError,
  FileError,
  ResourceError,
} from "../error/errorHandler.js";
import { installDependencies } from "../buildDependency/dependencyManager.js";
import {
  extractIsolationContext,
  resolveProjectPath,
} from "../common/projectPathUtils.js";

const distTargetDir = config.DIST_TARGET_DIR;

// 构建并发控制（无队列）
const buildingProjects = new Set(); // 正在构建中的项目
let currentBuilds = 0; // 当前并行构建数

// 将dist目录拷贝到指定目录
async function copyBuildOutputToTarget({
  req,
  projectPath,
  projectId,
  outStream,
}) {
  try {
    const sourceDir = path.join(projectPath, "dist");
    const targetBase = distTargetDir;
    const targetDir = path.join(targetBase, projectId, "dist");

    if (!fs.existsSync(sourceDir)) {
      const msg = `dist directory not found: ${sourceDir}`;
      log(projectId, "WARN", msg, { projectId });
      outStream && outStream.write(`${msg}\n`);
      return;
    }

    // 确保目标父目录存在
    if (!fs.existsSync(targetBase)) {
      fs.mkdirSync(targetBase, { recursive: true });
    }

    // 先清空旧目录
    if (fs.existsSync(targetDir)) {
      await fs.promises.rm(targetDir, { recursive: true, force: true });
    }

    // 复制 dist -> 目标目录
    if (fs.promises.cp) {
      await fs.promises.cp(sourceDir, targetDir, { recursive: true });
    } else {
      // Node 版本不支持 fs.promises.cp 时的降级方案
      const copyRecursiveSync = (src, dest) => {
        const stat = fs.statSync(src);
        if (stat.isDirectory()) {
          if (!fs.existsSync(dest)) {
            fs.mkdirSync(dest, { recursive: true });
          }
          for (const entry of fs.readdirSync(src)) {
            copyRecursiveSync(path.join(src, entry), path.join(dest, entry));
          }
        } else {
          fs.copyFileSync(src, dest);
        }
      };
      copyRecursiveSync(sourceDir, targetDir);
    }

    const okMsg = `dist directory copied to: ${targetDir}`;
    log(projectId, "INFO", okMsg, { projectId });
    outStream && outStream.write(`${okMsg}\n`);
  } catch (err) {
    const errMsg = `Failed to copy dist directory: ${err.message}`;
    log(projectId, "ERROR", errMsg, { projectId });
    outStream && outStream.write(`${errMsg}\n`);
    throw err;
  }
}

/**
 * 组装构建脚本失败的业务错误：turbo/tsc 的错误明细多在 stdout（stderr 通常只有摘要），
 * 两者合并后交错误解析器生成友好信息，并将明细（截断）拼进 message 透传给调用方
 * （agent/用户要能看到具体报错）。用业务错误（4xx）而非系统错误（5xx）：调用方按业务
 * 失败处理并直接展示 message，平台侧 PageAppFileClient 走 4xx 分支即可解析到响应体。
 */
function composeBuildScriptError(projectId, command, error, stdout, stderr) {
  const rawOutput = [stderr, stdout].filter(Boolean).join("\n").trim() || error.message;
  const errorParser = new BuildErrorParser();
  const userFriendlyMessage = errorParser.parseBuildError(rawOutput, projectId);
  const maxRawLength = 6000;
  const truncatedRaw = rawOutput.length > maxRawLength
    ? rawOutput.slice(0, maxRawLength) + `\n... (output truncated, total ${rawOutput.length} chars)`
    : rawOutput;
  return new BusinessError(`${userFriendlyMessage}\n${truncatedRaw}`, {
    originalError: error.message,
    command,
  });
}

/**
 * 以 argv 数组 + cwd 执行命令并收集输出（不经 shell）。
 * - 调用方传入的任何参数（如 basePath）都作为独立 argv 交给子进程，不会被 shell 当作元字符解释
 * - 使用 cross-spawn 而非 child_process.execFile：Windows 下 pnpm 是 pnpm.cmd，execFile 直接 spawn
 *   会 ENOENT，cross-spawn 能正确解析 .cmd（与项目内 git / 服务管理处的用法一致）
 * - 语义对齐原 exec：继承 env、输出总量超过 maxBuffer 时 kill 子进程并报错（与 exec 的
 *   "maxBuffer exceeded" 行为一致）、失败时抛出带 "Command failed: …" 前缀与 stdout/stderr 的
 *   Error（composeBuildScriptError 只用 message 与两路输出）
 * @param {string} command 可执行文件
 * @param {string[]} args 参数数组
 * @param {{ cwd: string, env?: NodeJS.ProcessEnv, maxBuffer?: number }} options
 * @returns {Promise<{ stdout: string, stderr: string }>}
 */
function runCapture(command, args, { cwd, env = process.env, maxBuffer = 10 * 1024 * 1024 }) {
  return new Promise((resolve, reject) => {
    const display = `${command} ${args.join(" ")}`;
    const child = spawn(command, args, { cwd, env, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    let overflowed = false;
    const append = (chunk, toStdout) => {
      if (overflowed) return;
      if (stdout.length + stderr.length + chunk.length > maxBuffer) {
        // 对齐 exec：超限即终止子进程（close 回调里据此报错）
        overflowed = true;
        try {
          child.kill();
        } catch (_) {}
        return;
      }
      if (toStdout) stdout += chunk;
      else stderr += chunk;
    };
    if (child.stdout) {
      child.stdout.setEncoding("utf8");
      child.stdout.on("data", (d) => append(d, true));
    }
    if (child.stderr) {
      child.stderr.setEncoding("utf8");
      child.stderr.on("data", (d) => append(d, false));
    }
    child.on("error", (err) => {
      // 对齐 exec 在无法启动进程时的错误形态
      const e = new Error(`Command failed: ${display}\n${err.message}`);
      e.code = err.code;
      reject(Object.assign(e, { stdout, stderr }));
    });
    child.on("close", (code, signal) => {
      if (overflowed) {
        const e = new Error(`Command failed: ${display}\nstdout maxBuffer length exceeded`);
        e.killed = true;
        return reject(Object.assign(e, { stdout, stderr }));
      }
      if (code === 0) {
        return resolve({ stdout, stderr });
      }
      const tail = stderr.trim();
      const e = new Error(
        `Command failed: ${display}${tail ? `\n${tail}` : ""}\nexited with code ${code}${signal ? `, signal ${signal}` : ""}`
      );
      e.code = code;
      e.signal = signal;
      reject(Object.assign(e, { stdout, stderr }));
    });
  });
}

//执行build脚本
function runBuildScript(projectId, projectPath, scriptName, extraArgs = []) {
  const args = ["run", scriptName];
  if (Array.isArray(extraArgs) && extraArgs.length > 0) {
    args.push("--", ...extraArgs.map((s) => String(s)));
  }
  const command = `pnpm ${args.join(" ")}`;
  logBuild(projectId, "INFO", "Execute command", { command, cwd: projectPath });
  // 同步输出到普通日志也打印一次，便于从统一日志流检索
  try {
    log(projectId, "INFO", "Execute build script", { command, cwd: projectPath });
  } catch (_) {}

  return runCapture("pnpm", args, { cwd: projectPath, env: process.env }).then(
    ({ stdout, stderr }) => {
      logBuild(projectId, "INFO", "Script execution completed", { stdout });
      return stdout;
    },
    (error) => {
      logBuild(projectId, "ERROR", "Execution error", {
        error: error.message,
        stderr: error.stderr,
        stdout: error.stdout,
      });
      throw composeBuildScriptError(projectId, command, error, error.stdout, error.stderr);
    }
  );
}

/**
 * 构建项目
 * @param {Object} req 请求对象
 * @param {string} projectId 项目ID
 * @returns {Promise<Object>} 构建结果
 */
async function buildProject(req, projectId) {
  const isolationContext = extractIsolationContext(req?.query || {});
  const projectPath = resolveProjectPath(projectId, isolationContext);
  const jsonFilePath = path.join(projectPath, "package.json");

  const exists = fs.existsSync(jsonFilePath);
  if (!exists) {
    throw new ResourceError("Project missing package.json file", {
      projectId,
      projectPath,
    });
  }

  let jsonContent;
  try {
    jsonContent = JSON.parse(fs.readFileSync(jsonFilePath, "utf8"));
  } catch (error) {
    throw new FileError("package.json file format error", {
      projectId,
      jsonFilePath,
      originalError: error.message,
    });
  }

  const jsonScripts = jsonContent.scripts;
  const buildScript = jsonScripts.build;
  if (!buildScript) {
    log(projectId, "WARN", "Project missing build script", {
      projectId,
      requestId: req.requestId,
    });
    throw new BusinessError("Project missing build script", { projectId });
  }

  // 项目级互斥：同一项目仅允许一个构建
  if (buildingProjects.has(projectId)) {
    throw new BusinessError("This project is being built", { projectId });
  }

  // 全局并发限制
  const max = Number.isFinite(config.MAX_BUILD_CONCURRENCY)
    ? config.MAX_BUILD_CONCURRENCY
    : 20;
  if (currentBuilds >= max) {
    throw new BusinessError("Concurrency is full, please try again later", {
      currentBuilds,
      maxConcurrency: max,
    });
  }

  // 直接执行同步构建（空闲）
  buildingProjects.add(projectId);
  currentBuilds += 1;
  try {
    // 读取并规范化 basePath（仅对 Vite 有效）
    let basePath = "";
    if (req && req.query && typeof req.query.basePath === "string") {
      basePath = req.query.basePath;
    }
    if (basePath) {
      if (!basePath.startsWith("/")) basePath = "/" + basePath;
      if (!basePath.endsWith("/")) basePath = basePath + "/";
    }

    const buildExtraArgs = [];
    // 若脚本包含 vite，则传入 --base
    if (
      typeof buildScript === "string" &&
      buildScript.includes("vite") &&
      basePath
    ) {
      buildExtraArgs.push("--base", basePath);
    }

    // 若使用 Vite 构建，追加 --debug 以输出调试信息
    if (typeof buildScript === "string" && buildScript.includes("vite")) {
      buildExtraArgs.push("--debug");
    }

    // 安装依赖
    log(projectId, "INFO", "Start installing dependencies", { projectId });
    await installDependencies(req, projectId, projectPath);

    // 执行构建：Vite 直接使用 pnpm exec，避免 npm-run 参数分隔影响
    if (typeof buildScript === "string" && buildScript.includes("vite")) {
      const viteArgs = ["exec", "vite", "build", ...buildExtraArgs, "--debug"];
      // argv 数组 + cwd 执行（不经 shell）：basePath 等参数不会被当作 shell 元字符解释
      const command = `pnpm ${viteArgs.join(" ")}`;
      logBuild(projectId, "INFO", "Execute command(direct vite)", { command, cwd: projectPath });
      try {
        log(projectId, "INFO", "Execute build script(direct vite)", {
          command,
          cwd: projectPath,
        });
      } catch (_) {}
      try {
        const { stdout } = await runCapture("pnpm", viteArgs, { cwd: projectPath, env: process.env });
        logBuild(projectId, "INFO", "Script execution completed", { stdout });
      } catch (error) {
        logBuild(projectId, "ERROR", "Execution error", {
          error: error.message,
          stderr: error.stderr,
          stdout: error.stdout,
        });
        throw composeBuildScriptError(projectId, command, error, error.stdout, error.stderr);
      }
    } else {
      log(projectId, "INFO", "Start synchronously executing build script", { projectId });
      await runBuildScript(projectId, projectPath, "build", buildExtraArgs);
    }

    // 拷贝 dist
    await copyBuildOutputToTarget({ req, projectPath, projectId });
    return {
      success: true,
      message: "Build completed",
      projectId,
    };
  } finally {
    buildingProjects.delete(projectId);
    currentBuilds -= 1;
  }
}

export { buildProject, copyBuildOutputToTarget, runBuildScript };
