import express from "express";
import multer from "multer";
import fs from "fs";
import path from "path";
import config from "../appConfig/index.js";
import { log } from "../utils/log/logUtils.js";
import { ValidationError, asyncHandler } from "../utils/error/errorHandler.js";
import { trackMulterTempPath, cleanupMulterFiles } from "../utils/common/multerCleanup.js";
import {
  contentTypeFor,
  listSandboxDir,
  statSandboxEntry,
  createSandboxDirectory,
  createSandboxFile,
  renameSandboxEntry,
  moveSandboxEntries,
  copySandboxEntries,
  deleteSandboxEntries,
  storeUploadedFiles,
  readSandboxContent,
  writeSandboxContent,
  searchSandboxFiles,
  resolveSandboxDownload,
  createSandboxZip,
  getSandboxFileConfig,
  sandboxUploadTempDir,
} from "../utils/computer/sandboxFileUtils.js";

/**
 * 沙箱文件管理路由（云电脑管理界面）：/api/sandbox-files/*
 *
 * 鉴权层次：x-api-key 由容器入口层校验，沙箱归属与登录态在 Java 网关（agent-platform）完成——网关按 sandboxId
 * 解析目标机器的 file-server 并代理请求；file-server 与目标机器同机运行，本身不做鉴权（与 /fs/*、computer 路由一致），
 * 只认配置根目录（SANDBOX_FILE_ROOT_DIR），由运维保证端口仅内网可达。
 * 接口约定：所有 path 均为相对根目录的相对路径（空为根，分隔符 /）；变更类接口参数走 JSON body
 * （规避 query 编码问题，与 /fs/mkdir 同一考虑）；批量操作逐项返回结果。
 */

const sandboxFileRouter = express.Router();
const LOG_ID = "sandbox-files";

/**
 * 沙箱文件管理 JSON 体上限（必须挂在 server.js 的全局 express.json 之前才有效）：
 * 全局 limit 是 2000mb（为项目大包设计），若等到路由层再拒绝，一个 2GB 的 PUT /content 已被整体读进内存。
 * 上限 = max(文本内容上限 × 4, 4mb)：内容经 JSON 转义会膨胀（\uXXXX 形态最多 6 倍；浏览器 / 网关 Jackson 按 UTF-8 直出约 1 倍），
 * 4 倍覆盖常见转义；其余 JSON 接口（paths ≤ 1000 条）远小于 4mb。只拦 application/json，multipart 上传不在此限。
 * 只能预判 Content-Length：带体的 chunked JSON 无法预判大小，一律 411 拒绝。两者（Content-Length / Transfer-Encoding）皆无的
 * 请求按 RFC 7230 §3.3.3 即无体（客户端若仍发字节，llhttp 会把它当作下一个请求解析成 400，进不了解析器）——放行无内存风险。
 */
export function sandboxFileBodyLimit(req, res, next) {
  if (!req.is("application/json")) {
    return next();
  }
  const hasBody = req.method === "POST" || req.method === "PUT" || req.method === "PATCH" || req.method === "DELETE";
  const maxBytes = Math.max(config.SANDBOX_FILE_CONTENT_MAX_BYTES * 4, 4 * 1024 * 1024);
  const length = Number(req.headers["content-length"]);
  if (hasBody && req.headers["transfer-encoding"]) {
    return rejectAfterDrain(req, res, 411, {
      success: false,
      code: "INVALID_PARAM",
      error: { type: "LENGTH_REQUIRED", message: "JSON 请求体必须带 Content-Length（不接受 chunked）" },
    });
  }
  if (!Number.isFinite(length) || length <= maxBytes) {
    return next();
  }
  return rejectAfterDrain(req, res, 413, {
    success: false,
    code: "TOO_LARGE",
    error: { type: "PAYLOAD_TOO_LARGE", message: `请求体超过上限 ${maxBytes} 字节`, maxSize: maxBytes, size: length },
  });
}

/**
 * 读完（丢弃）请求体后再回应：响应若先于请求体结束，Node 丢弃剩余体时客户端还在写，收到的是 RST 而不是状态码
 * （浏览器表现为"网络错误"）。体在 2s 内发完就等它；超大 / 恶意体不等，直接回应，剩余交给 Node 丢弃。不缓冲，内存恒定。
 */
function rejectAfterDrain(req, res, status, payload) {
  // 守卫挂在请求日志中间件之前，不记一条就完全看不见拒绝事件（排障需要知道是谁在发超大 / chunked 体）
  log(LOG_ID, "WARN", "Rejected oversized or chunked JSON body before parsing", {
    method: req.method,
    url: req.originalUrl,
    ip: req.ip,
    status,
    contentLength: req.headers["content-length"] ?? null,
    transferEncoding: req.headers["transfer-encoding"] ?? null,
  });
  const body = JSON.stringify(payload);
  res.setHeader("Connection", "close");
  let finished = false;
  const respond = () => {
    if (finished || res.headersSent) {
      return;
    }
    finished = true;
    res.status(status).type("application/json").end(body);
  };
  const timer = setTimeout(respond, 2000);
  const clear = () => clearTimeout(timer);
  req.on("end", () => {
    clear();
    respond();
  });
  req.on("error", clear);
  req.on("aborted", clear);
  req.resume();
  return undefined;
}

// 上传暂存文件请求级清理（挂在 router 级，覆盖上传路由）：已落盘（link + 删源 / rename）的暂存路径 unlink 报 ENOENT 被静默忽略
sandboxFileRouter.use(cleanupMulterFiles);

// 上传走磁盘存储（不读进内存）：暂存到 {root}/.tmp/uploads，与最终落盘位置同一文件系统，link / rename 零拷贝
const uploadStorage = multer.diskStorage({
  destination: (req, file, cb) => {
    try {
      const tmpDir = sandboxUploadTempDir();
      // 根目录缺失时一并创建（与 COMPUTER_WORKSPACE_DIR 首次写入即建同口径）
      fs.mkdirSync(tmpDir, { recursive: true });
      req._multerUploadDir = tmpDir;
      cb(null, tmpDir);
    } catch (err) {
      cb(err);
    }
  },
  filename: (req, file, cb) => {
    // 暂存名不带原始文件名（原名可能超长 / 含特殊字符），原名由 handler 用 originalname 落盘；
    // 扩展名只保留字母数字并限长（防超长 / 含分隔符的"扩展名"进暂存路径）
    const uniqueSuffix = `${Date.now()}_${process.pid}_${Math.round(Math.random() * 1e6)}`;
    const ext = path.extname(file.originalname || "").replace(/[^A-Za-z0-9]/g, "").slice(0, 16);
    const filename = `${uniqueSuffix}${ext ? `.${ext}` : ""}`;
    // 写盘时登记暂存路径，请求结束统一清理；目录缺失不登记（防御：join("", filename) 会误删 CWD 下同名文件）
    if (req._multerUploadDir) {
      trackMulterTempPath(req, path.join(req._multerUploadDir, filename));
    }
    cb(null, filename);
  },
});

/**
 * 按请求创建 multer 实例：multer 在构造时固化 limits，按请求读取配置才能让上限配置即时生效
 * （multer() 本身轻量，真正解析发生在调用返回的中间件时）。
 */
function uploadFiles(req, res, next) {
  multer({
    storage: uploadStorage,
    limits: {
      fileSize: config.SANDBOX_FILE_UPLOAD_MAX_BYTES,
      files: config.SANDBOX_FILE_UPLOAD_MAX_COUNT,
    },
  }).array("files")(req, res, next);
}

/**
 * 上传路由的 multer 错误映射：按本模块的上限给出准确提示（全局 errorHandler 的 LIMIT_FILE_SIZE 文案
 * 取的是 UPLOAD_MAX_FILE_SIZE_BYTES，与本模块上限不同）；其余错误交给全局 errorHandler。
 */
function uploadErrorHandler(err, req, res, next) {
  if (err && err.name === "MulterError") {
    if (err.code === "LIMIT_FILE_SIZE") {
      return next(
        new ValidationError("单文件大小超过上传上限", {
          field: "files",
          code: "TOO_LARGE",
          maxSize: config.SANDBOX_FILE_UPLOAD_MAX_BYTES,
        })
      );
    }
    if (err.code === "LIMIT_FILE_COUNT") {
      return next(
        new ValidationError("单次上传文件数超过上限", {
          field: "files",
          code: "TOO_MANY_FILES",
          maxCount: config.SANDBOX_FILE_UPLOAD_MAX_COUNT,
        })
      );
    }
    if (err.code === "LIMIT_UNEXPECTED_FILE") {
      // 全局映射的文案指向 'file' 字段，本模块的字段名是 files
      return next(
        new ValidationError("File field name error, please use 'files' field to upload files", {
          field: err.field,
          code: "INVALID_PARAM",
        })
      );
    }
  }
  next(err);
}

/** query 布尔归一：1 / true（大小写不敏感）为真，其余为假 */
function queryBool(value) {
  const v = String(value ?? "").trim().toLowerCase();
  return v === "1" || v === "true";
}

/** multipart 中的数组字段可能被序列化成 JSON 字符串（与 computerRoutes 同一兼容处理） */
function normalizeStringArray(value) {
  if (Array.isArray(value)) {
    return value.map((item) => String(item));
  }
  if (typeof value === "string" && value.trim()) {
    try {
      const parsed = JSON.parse(value);
      return Array.isArray(parsed) ? parsed.map((item) => String(item)) : [value];
    } catch {
      return [value];
    }
  }
  return [];
}

/** Content-Disposition：兼容中文等非 ASCII 文件名（RFC 5987 filename*），与 computer 域 zip 下载同一写法 */
function setAttachmentHeader(res, fileName) {
  const encoded = encodeURIComponent(fileName);
  res.setHeader("Content-Disposition", `attachment; filename="${encoded}"; filename*=UTF-8''${encoded}`);
}

/** zip 流式响应：响应头在首块数据前即发出，归档中途失败无法再返回 JSON 信封，只能销毁连接（与 computer 域 zip 下载同口径） */
function pipeZip(res, archive, zipName) {
  res.setHeader("Content-Type", "application/zip");
  setAttachmentHeader(res, zipName);
  archive.on("error", (err) => {
    log(LOG_ID, "ERROR", "Zip archive stream failed", { zipName, error: err.message });
    res.destroy(err);
  });
  archive.pipe(res);
  archive.finalize();
}

const routes = [
  {
    // 模块运行配置：上限 / 冲突策略 / 根路径，供前端提示与预校验
    path: "/config",
    method: "get",
    handler: asyncHandler(async (req, res) => {
      res.status(200).json({ success: true, ...getSandboxFileConfig() });
    }),
  },
  {
    // 列出一层子项（含完整元数据 + counts）
    path: "/list",
    method: "get",
    handler: asyncHandler(async (req, res) => {
      const { path: relPath, type, limit } = req.query;
      const result = await listSandboxDir(relPath, {
        type,
        showHidden: queryBool(req.query.showHidden),
        limit,
      });
      res.status(200).json({ success: true, ...result });
    }),
  },
  {
    path: "/stat",
    method: "get",
    handler: asyncHandler(async (req, res) => {
      const { path: relPath } = req.query;
      const entry = await statSandboxEntry(relPath, { showHidden: queryBool(req.query.showHidden) });
      res.status(200).json({ success: true, entry });
    }),
  },
  {
    path: "/search",
    method: "get",
    handler: asyncHandler(async (req, res) => {
      const { path: relPath, kw, type, limit, maxVisit, timeoutMs } = req.query;
      const result = await searchSandboxFiles(relPath, kw, { type, limit, maxVisit, timeoutMs });
      res.status(200).json({ success: true, ...result });
    }),
  },
  {
    // 文本内容读取（预览 / 编辑器加载）
    path: "/content",
    method: "get",
    handler: asyncHandler(async (req, res) => {
      const { path: relPath } = req.query;
      const result = await readSandboxContent(relPath);
      res.status(200).json({ success: true, ...result });
    }),
  },
  {
    // 文本内容写入（编辑器保存）
    path: "/content",
    method: "put",
    handler: asyncHandler(async (req, res) => {
      const { path: relPath, content } = req.body || {};
      const result = await writeSandboxContent(relPath, content);
      res.status(200).json({ success: true, ...result });
    }),
  },
  {
    path: "/mkdir",
    method: "post",
    handler: asyncHandler(async (req, res) => {
      const { parentPath, name } = req.body || {};
      const entry = await createSandboxDirectory(parentPath, name);
      res.status(200).json({ success: true, entry });
    }),
  },
  {
    path: "/create-file",
    method: "post",
    handler: asyncHandler(async (req, res) => {
      const { parentPath, name } = req.body || {};
      const entry = await createSandboxFile(parentPath, name);
      res.status(200).json({ success: true, entry });
    }),
  },
  {
    path: "/rename",
    method: "post",
    handler: asyncHandler(async (req, res) => {
      const { path: relPath, newName } = req.body || {};
      const entry = await renameSandboxEntry(relPath, newName);
      res.status(200).json({ success: true, entry });
    }),
  },
  {
    path: "/move",
    method: "post",
    handler: asyncHandler(async (req, res) => {
      const { paths, destDir, conflictPolicy } = req.body || {};
      const result = await moveSandboxEntries(paths, destDir, { conflictPolicy });
      res.status(200).json({ success: true, ...result });
    }),
  },
  {
    path: "/copy",
    method: "post",
    handler: asyncHandler(async (req, res) => {
      const { paths, destDir, conflictPolicy } = req.body || {};
      const result = await copySandboxEntries(paths, destDir, { conflictPolicy });
      res.status(200).json({ success: true, ...result });
    }),
  },
  {
    path: "/delete",
    method: "post",
    handler: asyncHandler(async (req, res) => {
      const { paths } = req.body || {};
      log(LOG_ID, "INFO", "Delete request", { paths: Array.isArray(paths) ? paths.length : 0 });
      const result = await deleteSandboxEntries(paths);
      res.status(200).json({ success: true, ...result });
    }),
  },
  {
    // 上传：files[] 多文件；path 目标目录；relativePaths[] 与 files 同序的落盘路径（相对 path；不传 path 时相对根目录，二选一不混用）；conflictPolicy 可覆盖配置
    path: "/upload",
    method: "post",
    middleware: uploadFiles,
    errorHandler: uploadErrorHandler,
    handler: asyncHandler(async (req, res) => {
      const { path: destPath, relativePaths, conflictPolicy } = req.body || {};
      const files = req.files || [];
      log(LOG_ID, "INFO", "Upload request", {
        destPath,
        filesCount: files.length,
        totalBytes: files.reduce((sum, file) => sum + (file.size || 0), 0),
        conflictPolicy: conflictPolicy || "(config)",
      });
      const result = await storeUploadedFiles(files, destPath, {
        relativePaths: normalizeStringArray(relativePaths),
        conflictPolicy,
      });
      res.status(200).json({ success: true, ...result });
    }),
  },
  {
    // 单条目下载：文件流式（支持 Range，disposition=inline 供视频/图片在线预览）；目录 zip 流
    path: "/download",
    method: "get",
    handler: asyncHandler(async (req, res, next) => {
      const { path: relPath, disposition } = req.query;
      const target = await resolveSandboxDownload(relPath);
      if (target.isDir) {
        const { archive, zipName, totalBytes, fileCount } = await createSandboxZip([target.rel]);
        log(LOG_ID, "INFO", "Download directory as zip", { path: target.rel, zipName, totalBytes, fileCount });
        return pipeZip(res, archive, zipName);
      }
      log(LOG_ID, "INFO", "Download file", { path: target.rel, size: target.size, disposition });
      // attachment 时显式设置下载文件名；inline 不设 Content-Disposition，由浏览器按 Content-Type 渲染
      if (String(disposition ?? "").trim().toLowerCase() !== "inline") {
        setAttachmentHeader(res, target.name);
      }
      // Content-Type 与列表接口同源（.mp4 显式 video/mp4，Safari <video> 不认 send 默认的 application/mp4；
      // send 对已设置的 Content-Type 不覆盖）
      res.setHeader("Content-Type", contentTypeFor(target.name));
      // dotfiles: "allow"——用户显式下载的隐藏文件不拦截；Range / If-Range / ETag 由 sendFile 处理
      return res.sendFile(target.absPath, { dotfiles: "allow" }, (err) => {
        // 客户端中途取消（headersSent / 连接已销毁）：再走 next 会往已关闭的连接写 JSON 并记一条 ERROR
        if (err) {
          if (res.headersSent || res.destroyed) {
            log(LOG_ID, "DEBUG", "Download aborted by client", { path: target.rel, error: err.code || err.message });
            return undefined;
          }
          return next(err);
        }
        return undefined;
      });
    }),
  },
  {
    // 多选下载：zip 流（POST 返回流，前端用隐藏表单提交或 fetch+blob）
    path: "/download-multi",
    method: "post",
    handler: asyncHandler(async (req, res) => {
      const { paths, zipName } = req.body || {};
      const { archive, zipName: finalName, totalBytes, fileCount } = await createSandboxZip(paths, { zipName });
      log(LOG_ID, "INFO", "Download multiple entries as zip", {
        paths: Array.isArray(paths) ? paths : [],
        zipName: finalName,
        totalBytes,
        fileCount,
      });
      pipeZip(res, archive, finalName);
    }),
  },
];

routes.forEach((route) => {
  const chain = [];
  if (route.middleware) {
    chain.push(route.middleware);
  }
  if (route.errorHandler) {
    chain.push(route.errorHandler);
  }
  chain.push(route.handler);
  sandboxFileRouter[route.method](route.path, ...chain);
});

export default sandboxFileRouter;
