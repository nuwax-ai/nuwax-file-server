import express from "express";
import JSONbig from "json-bigint";
import swaggerUi from "swagger-ui-express";
import swaggerSpecs from "./config/swagger.js";
import config from "./appConfig/index.js";
import { log, logger } from "./utils/log/logUtils.js";
import logCacheManager from "./utils/log/logCacheManager.js";
import { errorHandler, notFoundHandler } from "./utils/error/errorHandler.js";
import router from "./routes/router.js";
import { sandboxFileBodyLimitError } from "./routes/sandboxFileRoutes.js";
import { cleanupInitProjectOnStartup } from "./utils/project/initProjectCleanupUtils.js";
import { resolveServiceContext, resolveWorkspaceDir } from "./utils/computer/workspaceContext.js";
import { escapesRoot } from "./utils/computer/computerFileUtils.js";
import { assertSafeSegment } from "./utils/common/projectPathUtils.js";
import { startScheduler, stopScheduler } from "./scheduler/pnpmPruneScheduler.js";
import path from "path";
import fs from "fs";
import fsp from "fs/promises";

const app = express();

// 沙箱文件管理：JSON 体按 8mb 流式限额。必须挂在全局 express.json（limit 2000mb，为项目大包设计）之前——
// body-parser 在读取流时逐字节计数，超限即 413，不依赖 Content-Length（Java 网关的 RestTemplate 发 JSON 用 chunked）；
// 先挂载的解析器消费 body 后置 req._body，后面的全局解析器直接跳过，其它路由不受影响。multipart 上传不在此限；
// 超限映射须与解析器同处注册（router 级中间件收不到）
app.use("/api/sandbox-files", express.json({ limit: "8mb" }), sandboxFileBodyLimitError);

// 解析 JSON 请求体，使用 json-bigint 处理大整数
app.use(
  express.json({
    limit: config.REQUEST_BODY_LIMIT,
    reviver: (key, value) => {
      // 对于大整数，保持为字符串
      if (typeof value === "number" && !Number.isSafeInteger(value)) {
        return value.toString();
      }
      return value;
    },
  })
);

// 解析 URL 编码的请求体
app.use(
  express.urlencoded({ extended: true, limit: config.REQUEST_BODY_LIMIT })
);

// 使用日志中间件
app.use(logger);

// 帮助方法：对 URL 路径做尽可能多次解码（处理客户端双重编码等情况）
const safeDecodePath = (p) => {
  let prev = p;
  try {
    // 连续解码直到不再变化或解码失败
    while (true) {
      const decoded = decodeURIComponent(prev);
      if (decoded === prev) break;
      prev = decoded;
    }
  } catch (e) {
    // 非法编码时直接返回当前结果，避免抛错
  }
  return prev;
};

// 帮助方法：获取文件大小并通过自定义头 X-File-Size 返回
// 说明：网关开启 gzip 压缩时会去掉 Content-Length（改为 chunked），
// 且跨域下未在 Access-Control-Expose-Headers 中暴露的头前端也读不到，
// 因此通过自定义头 X-File-Size 始终返回完整文件大小（Range 请求时也是全量大小）
const setFileSizeHeader = async (res, fullPath) => {
  try {
    const stat = await fsp.stat(fullPath);
    if (stat.isFile()) {
      res.setHeader("X-File-Size", stat.size);
    }
  } catch (e) {
    // 文件不存在或不可访问时不设置该头，交由 sendFile 正常处理（404）
  }
};

// 静态文件服务：提供页面工程文件的直接访问
// 格式1: /api/page/static/<projectId>/<path/to/file> -> config.PROJECT_SOURCE_DIR
app.use("/api/page/static/:projectId", async (req, res, next) => {
  const { projectId } = req.params;
  // req.path 是挂载点之后的路径，形如 "/path/to/file"
  let filePath = req.path || "/";
  if (!projectId || filePath === "/") {
    return res.status(404).send("Not Found");
  }
  // projectId 直接作为 PROJECT_SOURCE_DIR 下的一级目录名：为 .. 时会把根抬到父目录，
  // 使后续 escapesRoot 失效（父目录存在、realpath 成功），必须按单段名校验
  let safeProjectId;
  try {
    safeProjectId = assertSafeSegment(projectId, "projectId");
  } catch {
    return res.status(404).send("Not Found");
  }

  // 设置 CORS 头，允许跨域访问静态资源（必须在 sendFile 之前设置）
  const origin = req.headers.origin;
  // 如果请求包含 Origin，使用具体的 origin；否则使用 *
  // 注意：当使用 credentials 时，不能使用 *，必须使用具体的 origin
  const allowOrigin = origin || "*";
  res.header("Access-Control-Allow-Origin", allowOrigin);
  res.header("Access-Control-Allow-Methods", "HEAD,GET,POST,PUT,DELETE,OPTIONS");
  res.header("Access-Control-Allow-Headers", "Origin, X-Requested-With, Content-Type, Accept, Authorization, Cache-Control, Fragment");
  res.header("Access-Control-Expose-Headers", "Content-Type, X-File-Size");
  if (origin) {
    res.header("Access-Control-Allow-Credentials", "true");
    res.header("Vary", "Origin");
  }

  // 处理 OPTIONS 预检请求
  if (req.method === "OPTIONS") {
    return res.sendStatus(200);
  }

  // 去掉前导 "/"，转成相对路径
  filePath = filePath.replace(/^\/+/, "");
  // 对可能被多次编码的路径做安全解码（支持中文等）
  const decodedPath = safeDecodePath(filePath);

  const projectRoot = path.join(config.PROJECT_SOURCE_DIR, safeProjectId);
  const fullPath = path.join(projectRoot, decodedPath);
  // 项目目录不存在（如项目已删除）：与原 sendFile ENOENT → next() 路径一致，交给 notFoundHandler 返回 404；
  // 不走 escapesRoot 的 fail-close 分支，避免同一场景响应体格式由 JSON 变为纯文本
  if (!fs.existsSync(projectRoot)) {
    return next();
  }
  // realpath 级根边界：路径经符号链接（含目录链接中段，如 link->/etc 后取 link/passwd）
  // 解析后越出项目目录的按 404 处理，不泄露内容与大小
  if (await escapesRoot(projectRoot, fullPath)) {
    return res.status(404).send("Not Found");
  }
  // 设置文件大小自定义头（须在 sendFile 之前）
  await setFileSizeHeader(res, fullPath);
  // 使用 headers 选项确保 CORS 头被保留
  const corsHeaders = {
    "Access-Control-Allow-Origin": allowOrigin,
    "Access-Control-Allow-Methods": "HEAD,GET,POST,PUT,DELETE,OPTIONS",
    "Access-Control-Allow-Headers": "Origin, X-Requested-With, Content-Type, Accept, Authorization, Cache-Control, Fragment",
  };
  if (origin) {
    corsHeaders["Access-Control-Allow-Credentials"] = "true";
    corsHeaders["Vary"] = "Origin";
  }

  return res.sendFile(
    fullPath,
    {
      // dotfiles: "ignore",
      dotfiles: "allow",
      headers: corsHeaders,
    },
    (err) => {
      if (err) return next();
    }
  );
});

// 静态文件服务：提供桌面文件的直接访问
// 格式2: /api/computer/static/<userId>/<cId>/<path/to/file> -> config.COMPUTER_WORKSPACE_DIR
app.use("/api/computer/static/:userId/:cId", async (req, res, next) => {
  const { userId, cId } = req.params;
  let filePath = req.path || "/";

  if (!userId || !cId || filePath === "/") {
    return res.status(404).send("Not Found");
  }

  // 设置 CORS 头，允许跨域访问静态资源（必须在 sendFile 之前设置）
  const origin = req.headers.origin;
  // 如果请求包含 Origin，使用具体的 origin；否则使用 *
  // 注意：当使用 credentials 时，不能使用 *，必须使用具体的 origin
  const allowOrigin = origin || "*";
  res.header("Access-Control-Allow-Origin", allowOrigin);
  res.header("Access-Control-Allow-Methods", "HEAD,GET,POST,PUT,DELETE,OPTIONS");
  res.header("Access-Control-Allow-Headers", "Origin, X-Requested-With, Content-Type, Accept, Authorization, Cache-Control, Range, If-Range");
  res.header("Access-Control-Expose-Headers", "Content-Type, Content-Length, Content-Range, Accept-Ranges, ETag, Last-Modified, X-File-Size");
  if (origin) {
    res.header("Access-Control-Allow-Credentials", "true");
    res.header("Vary", "Origin");
  }

  // 处理 OPTIONS 预检请求
  if (req.method === "OPTIONS") {
    return res.sendStatus(200);
  }

  // 去掉前导 "/"，确保是相对路径
  filePath = filePath.replace(/^\/+/, "");
  // 安全多次解码，解决 "%25E4%25BD%25A0" 这种双重编码的中文
  const decodedPath = safeDecodePath(filePath);

  // customTargetDir 非空时直接从该目录解析文件，否则按项目类型定位（userapp: USERAPP_WORKSPACE_DIR/{appId}，其余: COMPUTER_WORKSPACE_DIR/{userId}/{cId}）
  const { customTargetDir } = req.query;
  const service = resolveServiceContext(req);
  const targetRoot = (customTargetDir && customTargetDir.trim())
    ? customTargetDir.trim()
    : resolveWorkspaceDir(service, userId, cId);
  const fullPath = path.join(targetRoot, decodedPath);

  // 目标根不存在：与原 sendFile ENOENT → next() 路径一致，交给 notFoundHandler 返回 404
  if (!fs.existsSync(targetRoot)) {
    return next();
  }
  // realpath 级根边界：路径经符号链接（含目录链接中段）解析后越出目标根的按 404 处理，
  // 不泄露内容与大小（与 file-list/resolve-file 的 escapesRoot 同一守卫）
  if (await escapesRoot(targetRoot, fullPath)) {
    return res.status(404).send("Not Found");
  }

  // 设置文件大小自定义头（须在 sendFile 之前）
  await setFileSizeHeader(res, fullPath);

  // 使用 headers 选项确保 CORS 头被保留
  const corsHeaders = {
    "Access-Control-Allow-Origin": allowOrigin,
    "Access-Control-Allow-Methods": "HEAD,GET,POST,PUT,DELETE,OPTIONS",
    "Access-Control-Allow-Headers": "Origin, X-Requested-With, Content-Type, Accept, Authorization, Cache-Control, Range, If-Range",
    "Access-Control-Expose-Headers": "Content-Type, Content-Length, Content-Range, Accept-Ranges, ETag, Last-Modified, X-File-Size",
  };
  if (origin) {
    corsHeaders["Access-Control-Allow-Credentials"] = "true";
    corsHeaders["Vary"] = "Origin";
  }

  return res.sendFile(
    fullPath,
    {
      // dotfiles: "ignore",
      dotfiles: "allow",
      headers: corsHeaders,
    },
    (err) => {
      if (err) return next();
    }
  );
});

// Swagger API 文档
app.use(
  "/api-docs",
  swaggerUi.serve,
  swaggerUi.setup(swaggerSpecs, {
    customCss: ".swagger-ui .topbar { display: none }",
    customSiteTitle: "nuwax-file-server API Documentation",
  })
);

// 使用路由配置
app.use(router);

// 404处理中间件（必须在所有路由之后）
app.use(notFoundHandler);

// 全局错误处理中间件（必须在最后）
app.use(errorHandler);

// 启动服务器
const server = app.listen(config.PORT, async () => {
  log(
    "default",
    "INFO",
    `Server is running on port ${config.PORT} (${config.NODE_ENV} mode)`
  );

  // 项目启动时清理初始化项目文件夹,目的是更新初始化包时,只需要更新zip包
  await cleanupInitProjectOnStartup(config);

  // 启动 pnpm prune 定时任务
  try {
    startScheduler();
  } catch (error) {
    log("default", "ERROR", `pnpm prune scheduled task failed to start: ${error.message}`);
  }

  // 沙箱文件管理根目录存在性提示（不自动创建：/home/user 由容器镜像提供，缺失多为配置错误；
  // /api/sandbox-files 在根缺失期间 list 返回空、写操作报"目录不存在"）
  try {
    if (!fs.existsSync(config.SANDBOX_FILE_ROOT_DIR)) {
      log("default", "WARN", `SANDBOX_FILE_ROOT_DIR does not exist: ${config.SANDBOX_FILE_ROOT_DIR}`);
    }
  } catch (error) {
    log("default", "WARN", `SANDBOX_FILE_ROOT_DIR check failed: ${error.message}`);
  }
});

// 设置服务器超时时间 10 分钟（默认是 120 秒）
// 对于长时间运行的操作（如依赖安装、构建）是必要的
server.timeout = 600000; // 10 分钟
server.keepAliveTimeout = 610000; // 略大于 timeout
server.headersTimeout = 620000; // 略大于 keepAliveTimeout
// Node 18+ requestTimeout 默认 300s：该计时器同样约束 keep-alive 空闲连接等待下一个请求的时长，
// 不显式调大的话空闲连接实际 300s 就被关，上面的 keepAliveTimeout=610s 不会生效到底
server.requestTimeout = 630000; // 略大于 headersTimeout

// 优雅退出处理
const gracefulShutdown = (signal) => {
  log("default", "INFO", `Received ${signal} signal, preparing graceful exit...`);
  
  // 停止定时任务
  stopScheduler();
  
  // 清理日志缓存管理器（清理定时器）
  try {
    logCacheManager.destroy();
    log("default", "INFO", "Log cache manager cleared");
  } catch (error) {
    log("default", "ERROR", `Failed to clear log cache manager: ${error.message}`);
  }
  
  // 关闭服务器
  server.close(() => {
    log("default", "INFO", "Server closed");
    process.exit(0);
  });

  // 如果 30 秒后还未退出，强制退出
  setTimeout(() => {
    log("default", "ERROR", "Force exit (timeout)");
    process.exit(1);
  }, 30000);
};

// 监听退出信号
process.on('SIGTERM', () => gracefulShutdown('SIGTERM'));
process.on('SIGINT', () => gracefulShutdown('SIGINT'));
