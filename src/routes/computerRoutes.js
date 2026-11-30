import express from "express";
import multer from "multer";
import fs from "fs";
import path from "path";
import { ValidationError, asyncHandler } from "../utils/error/errorHandler.js";
import { log } from "../utils/log/logUtils.js";
import config from "../appConfig/index.js";
import { createWorkspace, pushSkillsToWorkspace, initProjectTemplate, installProjectDependencies, executeCommand, deleteWorkspace, zipWorkspace, buildAgentPackage, cleanupBuildArtifacts, } from "../utils/computer/computerUtils.js";
import {
  getFileList,
  getFileMeta,
  resolveExistingFile,
  searchFiles,
  updateFiles,
  uploadFile,
  uploadFiles,
  generateFile,
  downloadAllFiles,
  getLatestLogs,
  importProject,
} from "../utils/computer/computerFileUtils.js";
import { isSingleUserVolume, resolveServiceContext } from "../utils/computer/workspaceContext.js";
import { listFsRoots, listFsChildren, createFsDirectory, renameFsDirectory } from "../utils/computer/fsBrowserUtils.js";
import { trackMulterTempPath, cleanupMulterFiles } from "../utils/common/multerCleanup.js";

const computerRouter = express.Router();

// 上传暂存文件请求级清理：见 utils/common/multerCleanup.js（挂在 router 级，覆盖全部上传路由）
computerRouter.use(cleanupMulterFiles);

// 使用磁盘存储，便于后续解压 zip
const upload = multer({
  storage: multer.diskStorage({
    destination: (req, file, cb) => {
      try {
        // 将临时上传目录放到工作空间下 .tmp（userApp 按 appId，其余按 COMPUTER_WORKSPACE_DIR/<userId>/<cId>；
        // 单用户卷形态没有 <userId> 这一层，按 COMPUTER_WORKSPACE_DIR/<cId>）。
        // header 在 multipart body 解析前即可用，userApp 判断一律取 header x-workspace-type（大小写不敏感）。
        const workspaceType =
          typeof req.headers["x-workspace-type"] === "string"
            ? req.headers["x-workspace-type"].trim().toLowerCase()
            : "";
        const appId =
          typeof req.headers["x-app-id"] === "string"
            ? req.headers["x-app-id"].trim()
            : "";

        let tmpUploadDir;
        if (workspaceType === "userapp" && appId) {
          const baseDir = config.USERAPP_WORKSPACE_DIR;
          if (!baseDir) {
            return cb(
              new Error("USERAPP_WORKSPACE_DIR is not configured, cannot determine upload temporary directory")
            );
          }
          tmpUploadDir = path.join(baseDir, String(appId), ".tmp");
        } else {
          const baseDir = config.COMPUTER_WORKSPACE_DIR;
          if (!baseDir) {
            return cb(
              new Error("COMPUTER_WORKSPACE_DIR is not configured, cannot determine upload temporary directory")
            );
          }
          const userId = req.body?.userId || "unknown";
          const cId = req.body?.cId || "unknown";
          // 单用户卷形态不做属主校验：这里的 userId 在 multipart body 解析前可能只是占位的 unknown，
          // 属主校验在 handler 解析工作区时做（computerUserRoot）。
          tmpUploadDir = isSingleUserVolume()
            ? path.join(baseDir, String(cId), ".tmp")
            : path.join(baseDir, String(userId), String(cId), ".tmp");
        }

        if (!fs.existsSync(tmpUploadDir)) {
          fs.mkdirSync(tmpUploadDir, { recursive: true });
        }

        req._multerUploadDir = tmpUploadDir;
        cb(null, tmpUploadDir);
      } catch (err) {
        cb(err);
      }
    },
    filename: (req, file, cb) => {
      const ext = path.extname(file.originalname) || ".zip";
      const baseName = path.basename(file.originalname, ext);
      const uniqueSuffix = `${Date.now()}_${Math.round(Math.random() * 1e6)}`;
      const filename = `${baseName}_${uniqueSuffix}${ext}`;
      // 写盘时登记暂存路径，请求结束统一清理（不受 handler 改写 req.file.path 影响）。
      // 目录缺失不登记——防御：join("", filename) 会得到相对进程 CWD 的路径，请求结束误删 CWD 下同名文件
      if (req._multerUploadDir) {
        trackMulterTempPath(req, path.join(req._multerUploadDir, filename));
      }
      cb(null, filename);
    },
  }),
  limits: {
    fileSize: config.UPLOAD_MAX_FILE_SIZE_BYTES,
  },
});

// Multer 错误处理中间件（复用通用模式）
function multerErrorHandler(err, req, res, next) {
  if (err && err.name === "MulterError") {
    return next(err);
  }
  if (err && (err.name === "ValidationError" || err instanceof ValidationError)) {
    return next(err);
  }
  next(err);
}

const routes = [
  {
    path: "/create-workspace",
    method: "post",
    middleware: upload.single("file"),
    handler: asyncHandler(async (req, res) => {
      const { userId, cId } = req.body || {};
      const file = req.file || null;
      const service = resolveServiceContext(req);
      const logId = `computer:${userId}:${cId}`;

      log(logId, "INFO", "Create workspace request", {
        userId,
        cId,
        workspaceType: service.workspaceType,
        appId: service.appId,
        hasFile: !!file,
        fileName: file?.originalname,
        fileSize: file?.size,
      });

      // 兼容老逻辑：仅处理上传 file，不处理 skillUrls
      const result = await createWorkspace(
        userId,
        cId,
        file,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        service
      );

      res.status(200).json({
        success: true,
        ...result,
      });
    }),
  },

  {
    path: "/create-workspace-v2",
    method: "post",
    middleware: upload.single("file"),
    handler: asyncHandler(async (req, res) => {
      const {
        userId,
        cId,
        agentId,
        skillUrls,
        skillUrlMap,
        skillNames,
        updateSkillNames,
        mcpServersConfig,
        hooksConfig,
        permissionsConfig,
        hookScripts,
      } = req.body || {};
      const file = req.file || null;
      const service = resolveServiceContext(req);
      const logId = `computer:${userId}:${cId}`;

      // multipart/form-data 中数组/对象可能被序列化成 JSON 字符串
      let normalizedSkillUrls = skillUrls;
      if (typeof skillUrls === "string") {
        try {
          normalizedSkillUrls = JSON.parse(skillUrls);
        } catch {
          normalizedSkillUrls = [skillUrls];
        }
      }

      let normalizedSkillUrlMap = skillUrlMap;
      if (typeof skillUrlMap === "string") {
        try {
          normalizedSkillUrlMap = JSON.parse(skillUrlMap);
        } catch {
          normalizedSkillUrlMap = null;
        }
      }

      let normalizedSkillNames = skillNames;
      if (typeof skillNames === "string") {
        try {
          const parsed = JSON.parse(skillNames);
          normalizedSkillNames = Array.isArray(parsed) ? parsed : [skillNames];
        } catch {
          normalizedSkillNames = skillNames.split(",").map((s) => s.trim()).filter(Boolean);
        }
      }

      let normalizedUpdateSkillNames = updateSkillNames;
      if (typeof updateSkillNames === "string") {
        try {
          const parsed = JSON.parse(updateSkillNames);
          normalizedUpdateSkillNames = Array.isArray(parsed) ? parsed : [updateSkillNames];
        } catch {
          normalizedUpdateSkillNames = updateSkillNames.split(",").map((s) => s.trim()).filter(Boolean);
        }
      }

      // hookScripts 可能是 JSON 字符串（multipart form 传数组会序列化）
      let normalizedHookScripts = hookScripts;
      if (typeof hookScripts === "string") {
        try {
          normalizedHookScripts = JSON.parse(hookScripts);
        } catch {
          normalizedHookScripts = null;
        }
      }

      const skillUrlsCount = Array.isArray(normalizedSkillUrls)
        ? normalizedSkillUrls.length
        : 0;
      const skillUrlMapCount =
        normalizedSkillUrlMap && typeof normalizedSkillUrlMap === "object" && !Array.isArray(normalizedSkillUrlMap)
          ? Object.keys(normalizedSkillUrlMap).length
          : 0;

      log(logId, "INFO", "Create workspace v2 request", {
        userId,
        cId,
        agentId,
        workspaceType: service.workspaceType,
        appId: service.appId,
        hasFile: !!file,
        fileName: file?.originalname,
        fileSize: file?.size,
        skillUrlsCount,
        skillUrlMapCount,
        skillNamesCount: Array.isArray(normalizedSkillNames) ? normalizedSkillNames.length : 0,
        updateSkillNamesCount: Array.isArray(normalizedUpdateSkillNames) ? normalizedUpdateSkillNames.length : 0,
        hasMcpServersConfig: !!mcpServersConfig,
        hasHooksConfig: !!hooksConfig,
        hasPermissionsConfig: !!permissionsConfig,
        hookScriptsCount: Array.isArray(normalizedHookScripts) ? normalizedHookScripts.length : 0,
      });

      const result = await createWorkspace(
        userId,
        cId,
        file,
        normalizedSkillUrls,
        mcpServersConfig,
        permissionsConfig,
        hooksConfig,
        normalizedHookScripts,
        agentId,
        normalizedSkillNames,
        normalizedUpdateSkillNames,
        normalizedSkillUrlMap,
        service
      );

      res.status(200).json({
        success: true,
        ...result,
      });
    }),
  },

  {
    path: "/push-skills-to-workspace",
    method: "post",
    middleware: upload.single("file"),
    handler: asyncHandler(async (req, res) => {
      const { userId, cId } = req.body || {};
      const file = req.file || null;
      const service = resolveServiceContext(req);
      const logId = `computer:${userId}:${cId}`;

      log(logId, "INFO", "推送技能到工作空间请求", {
        userId,
        cId,
        workspaceType: service.workspaceType,
        appId: service.appId,
        hasFile: !!file,
        fileName: file?.originalname,
        fileSize: file?.size,
      });

      // 兼容老逻辑：仅处理上传 file，不处理 skillUrls
      const result = await pushSkillsToWorkspace(userId, cId, file, undefined, undefined, service);

      res.status(200).json({
        success: true,
        ...result,
      });
    }),
  },

  {
    path: "/push-skills-to-workspace-v2",
    method: "post",
    middleware: upload.single("file"),
    handler: asyncHandler(async (req, res) => {
      const { userId, cId, agentId, skillUrls } = req.body || {};
      const file = req.file || null;
      const service = resolveServiceContext(req);
      const logId = `computer:${userId}:${cId}`;

      // multipart/form-data 中数组可能被序列化成 JSON 字符串
      let normalizedSkillUrls = skillUrls;
      if (typeof skillUrls === "string") {
        try {
          const parsed = JSON.parse(skillUrls);
          normalizedSkillUrls = Array.isArray(parsed) ? parsed : [skillUrls];
        } catch {
          normalizedSkillUrls = [skillUrls];
        }
      }

      log(logId, "INFO", "推送技能到工作空间请求(v2)", {
        userId,
        cId,
        agentId,
        workspaceType: service.workspaceType,
        appId: service.appId,
        hasFile: !!file,
        fileName: file?.originalname,
        fileSize: file?.size,
        skillUrlsCount: Array.isArray(normalizedSkillUrls) ? normalizedSkillUrls.length : 0,
      });

      const result = await pushSkillsToWorkspace(userId, cId, file, normalizedSkillUrls, agentId, service);

      res.status(200).json({
        success: true,
        ...result,
      });
    }),
  },

  {
    // 文件系统目录浏览（目录选择弹窗）：按绝对路径，不锚定工作空间、不带会话上下文
    path: "/fs/roots",
    method: "get",
    handler: asyncHandler(async (req, res) => {
      const result = await listFsRoots();
      res.status(200).json({ success: true, ...result });
    }),
  },
  {
    path: "/fs/children",
    method: "get",
    handler: asyncHandler(async (req, res) => {
      const { path: dirPath } = req.query;
      const result = await listFsChildren(dirPath);
      res.status(200).json({ success: true, ...result });
    }),
  },
  {
    // 目录选择弹窗：在指定目录下新建一层目录（参数走 JSON body，天然规避 query 编码问题）
    path: "/fs/mkdir",
    method: "post",
    handler: asyncHandler(async (req, res) => {
      const { parentPath, dirName } = req.body || {};
      const result = await createFsDirectory(parentPath, dirName);
      res.status(200).json({ success: true, ...result });
    }),
  },
  {
    // 目录选择弹窗：同目录重命名（newName 仅名字，不支持跨目录移动）
    path: "/fs/rename",
    method: "post",
    handler: asyncHandler(async (req, res) => {
      const { path: dirPath, newName } = req.body || {};
      const result = await renameFsDirectory(dirPath, newName);
      res.status(200).json({ success: true, ...result });
    }),
  },
  {
    path: "/get-file-list",
    method: "get",
    handler: asyncHandler(async (req, res) => {
      const { userId, cId, proxyPath, customTargetDir, relativePath, recursive, depth, type, limit } = req.query;
      const result = await getFileList(userId, cId, proxyPath, customTargetDir, relativePath, recursive, depth, type, limit, resolveServiceContext(req));
      res.status(200).json({ success: true, ...result });
    }),
  },
  {
    path: "/resolve-file",
    method: "get",
    handler: asyncHandler(async (req, res) => {
      const { userId, cId, proxyPath, customTargetDir, filePath } = req.query;
      const result = await resolveExistingFile(userId, cId, filePath, proxyPath, customTargetDir, resolveServiceContext(req));
      res.status(200).json({ success: true, ...result });
    }),
  },
  {
    // 批量查询文件元数据（大小/mtime/MIME/扩展名/软链目标/目录子项数）：与 /get-file-list 解耦，前端按需查询
    //（批量上限由调用方 fileMetaMaxBatch 下发，缺省 100、服务端硬顶 1000）
    path: "/get-file-meta",
    method: "post",
    handler: asyncHandler(async (req, res) => {
      const { userId, cId, customTargetDir, filePaths, fileMetaMaxBatch } = req.body || {};
      const result = await getFileMeta(userId, cId, filePaths, customTargetDir, resolveServiceContext(req), fileMetaMaxBatch);
      res.status(200).json({ success: true, ...result });
    }),
  },
  {
    path: "/search-files",
    method: "get",
    handler: asyncHandler(async (req, res) => {
      const {
        userId,
        cId,
        proxyPath,
        customTargetDir,
        relativePath,
        type,
        kw,
        limit,
        maxVisit,
        timeoutMs,
      } = req.query;
      const result = await searchFiles(
        userId,
        cId,
        proxyPath,
        kw,
        customTargetDir,
        relativePath,
        type,
        limit,
        maxVisit,
        timeoutMs,
        resolveServiceContext(req)
      );
      res.status(200).json({ success: true, ...result });
    }),
  },
  {
    path: "/files-update",
    method: "post",
    handler: asyncHandler(async (req, res) => {
      const { userId, cId, files, customTargetDir } = req.body || {};
      const logId = `computer:${userId}:${cId}`;
      log(logId, "INFO", "Files update", {
        userId,
        cId,
        filesCount: files ? files.length : 0,
      });

      // 解码文件内容（前端使用 encodeURIComponent 编码）
      if (files && Array.isArray(files)) {
        files.forEach((fileOp) => {
          if (!fileOp) return;

          // 只要有 contents 就解码
          if (typeof fileOp.contents === "string" && fileOp.contents) {
            try {
              fileOp.contents = decodeURIComponent(fileOp.contents);
            } catch (err) {
              log(logId, "WARN", "Decode file content failed", {
                fileName: fileOp.name,
                error: err.message,
              });
              // 如果解码失败，保持原样（可能前端没有编码）
            }
          }
        });
      }

      const result = await updateFiles(userId, cId, files, customTargetDir, resolveServiceContext(req));
      res.status(200).json(result);
    }),
  },
  {
    path: "/upload-file",
    method: "post",
    middleware: upload.single("file"),
    handler: asyncHandler(async (req, res) => {
      const { userId, cId, filePath, customTargetDir } = req.body || {};
      const file = req.file; // 从 multer 中间件获取上传的文件
      const logId = `computer:${userId}:${cId}`;

      log(logId, "INFO", "Upload single file", {
        userId,
        cId,
        filePath,
      });

      // 从磁盘读取文件内容（diskStorage 模式下 file.buffer 不存在）
      const fileBuffer = await fs.promises.readFile(file.path);

      // 构建文件对象，支持文本和二进制文件
      const fileObj = {
        buffer: fileBuffer,
        originalname: file.originalname,
        mimetype: file.mimetype,
        size: file.size,
      };

      try {
        const result = await uploadFile(userId, cId, fileObj, filePath, customTargetDir, resolveServiceContext(req));
        res.status(200).json(result);
      } finally {
        // 清理临时文件
        if (fs.existsSync(file.path)) {
          await fs.promises.unlink(file.path);
        }
      }
    }),
  },
  {
    path: "/generate-file",
    method: "post",
    handler: asyncHandler(async (req, res) => {
      const { userId, cId, fileName, content, customTargetDir } = req.body || {};
      const logId = `computer:${userId}:${cId}`;

      log(logId, "INFO", "Generate file request", {
        userId,
        cId,
        fileName,
        contentLength: typeof content === "string" ? content.length : 0,
      });

      const result = await generateFile(userId, cId, fileName, content, customTargetDir, resolveServiceContext(req));
      res.status(200).json(result);
    }),
  },
  {
    path: "/import-project",
    method: "post",
    middleware: upload.single("file"),
    handler: asyncHandler(async (req, res) => {
      const { userId, cId, customTargetDir } = req.body || {};
      const file = req.file;
      const logId = `computer:${userId}:${cId}`;

      log(logId, "INFO", "Import project request", {
        userId,
        cId,
        fileName: file?.originalname,
        fileSize: file?.size,
      });

      if (!file) {
        throw new ValidationError("file is required", { field: "file" });
      }

      const result = await importProject(userId, cId, file, customTargetDir, resolveServiceContext(req));
      res.status(200).json(result);
    }),
  },
  {
    path: "/upload-files",
    method: "post",
    middleware: upload.array("files"),
    handler: asyncHandler(async (req, res) => {
      const { userId, cId, filePaths, customTargetDir } = req.body || {};
      const files = req.files || []; // 从 multer 中间件获取上传的文件数组
      const logId = `computer:${userId}:${cId}`;

      // 标准化 filePaths 为数组格式，兼容单文件上传时可能传入字符串的情况
      const normalizedFilePaths = Array.isArray(filePaths)
        ? filePaths
        : typeof filePaths === "string"
        ? [filePaths]
        : filePaths;

      log(logId, "INFO", "Batch upload files request", {
        userId,
        cId,
        filesCount: files.length,
        filePathsCount: Array.isArray(normalizedFilePaths) ? normalizedFilePaths.length : 0,
      });

      // 从磁盘读取所有文件内容（diskStorage 模式下 file.buffer 不存在）
      const fileObjects = [];
      const tempFilePaths = [];

      try {
        for (const file of files) {
          tempFilePaths.push(file.path);
          const fileBuffer = await fs.promises.readFile(file.path);
          fileObjects.push({
            buffer: fileBuffer,
            originalname: file.originalname,
            mimetype: file.mimetype,
            size: file.size,
          });
        }

        // 调用批量上传工具函数
        const result = await uploadFiles(userId, cId, fileObjects, normalizedFilePaths, customTargetDir, resolveServiceContext(req));
        res.status(200).json(result);
      } finally {
        // 清理所有临时文件
        for (const tempPath of tempFilePaths) {
          if (fs.existsSync(tempPath)) {
            try {
              await fs.promises.unlink(tempPath);
            } catch (error) {
              log(logId, "WARN", "Clean temporary file failed", {
                tempPath,
                error: error.message,
              });
            }
          }
        }
      }
    }),
  },
  {
    path: "/install-project",
    method: "post",
    handler: asyncHandler(async (req, res) => {
      const { userId, cId, programmingLanguage } = req.body || {};
      const logId = `computer:${userId}:${cId}`;

      log(logId, "INFO", "Install project request", {
        userId,
        cId,
        programmingLanguage,
      });

      const result = await installProjectDependencies(userId, cId, programmingLanguage, resolveServiceContext(req));
      res.status(200).json({ success: true, ...result });
    }),
  },
  {
    path: "/init-project-template",
    method: "post",
    middleware: upload.single("file"),
    handler: asyncHandler(async (req, res) => {
      const { userId, cId, enableGit } = req.body || {};
      const file = req.file || null;
      const logId = `computer:${userId}:${cId}`;

      log(logId, "INFO", "Init project template request", {
        userId,
        cId,
        hasFile: !!file,
        fileName: file?.originalname,
        fileSize: file?.size,
        enableGit,
      });

      const result = await initProjectTemplate(userId, cId, file, enableGit, resolveServiceContext(req));

      res.status(200).json({
        success: true,
        ...result,
      });
    }),
  },
  {
    path: "/download-all-files",
    method: "get",
    handler: asyncHandler(async (req, res) => {
      const { userId, cId, customTargetDir } = req.query || {};
      const logId = `computer:${userId}:${cId}`;

      log(logId, "INFO", "Download all files request", {
        userId,
        cId,
      });

      const { archive, zipFileName } = await downloadAllFiles(
        userId,
        cId,
        customTargetDir,
        resolveServiceContext(req)
      );

      res.setHeader("Content-Type", "application/zip");
      // 兼容中文文件名
      const encodedName = encodeURIComponent(zipFileName);
      res.setHeader(
        "Content-Disposition",
        `attachment; filename="${encodedName}"; filename*=UTF-8''${encodedName}`
      );

      archive.on("error", (err) => {
        // 让全局错误处理中间件接管
        res.destroy(err);
      });

      archive.pipe(res);
      archive.finalize();
    }),
  },
  {
    path: "/execute-command",
    method: "post",
    handler: asyncHandler(async (req, res) => {
      const { userId, cId, command } = req.body || {};
      const logId = `computer:${userId}:${cId}`;

      log(logId, "INFO", "Execute command request", {
        userId,
        cId,
        command,
      });

      const result = await executeCommand(userId, cId, command, resolveServiceContext(req));
      res.status(200).json({ success: true, ...result });
    }),
  },
  {
    path: "/delete-workspace",
    method: "post",
    handler: asyncHandler(async (req, res) => {
      const { userId, cId } = req.body || {};
      const logId = `computer:${userId}:${cId}`;

      log(logId, "INFO", "Delete workspace request", {
        userId,
        cId,
      });

      const result = await deleteWorkspace(userId, cId, resolveServiceContext(req));
      res.status(200).json({ success: true, ...result });
    }),
  },
  {
    path: "/get-logs",
    method: "get",
    handler: asyncHandler(async (req, res) => {
      const { userId, cId, tailLines } = req.query;
      const parsed = tailLines ? parseInt(tailLines, 10) : 200;
      const safeTailLines = Number.isFinite(parsed) && parsed > 0 ? parsed : 200;

      const result = await getLatestLogs(userId, cId, safeTailLines, resolveServiceContext(req));
      res.status(200).json(result);
    }),
  },
  {
    path: "/zip-workspace",
    method: "post",
    handler: asyncHandler(async (req, res) => {
      const { userId, cId, excludeDirs } = req.body || {};
      const logId = `computer:${userId}:${cId}`;

      log(logId, "INFO", "Zip workspace request", {
        userId, cId, hasExcludeDirs: !!excludeDirs,
      });

      const { archive, zipFileName } = await zipWorkspace(userId, cId, excludeDirs || null, resolveServiceContext(req));

      res.setHeader("Content-Type", "application/zip");
      const encodedName = encodeURIComponent(zipFileName);
      res.setHeader(
        "Content-Disposition",
        `attachment; filename="${encodedName}"; filename*=UTF-8''${encodedName}`
      );

      archive.on("error", (err) => {
        res.destroy(err);
      });

      archive.pipe(res);
      archive.finalize();
    }),
  },
  {
    path: "/build-agent-package",
    method: "post",
    handler: asyncHandler(async (req, res) => {
      const { userId, cId, agentId, version } = req.body || {};
      const logId = `computer:${userId}:${cId}`;

      log(logId, "INFO", "Build agent package request", {
        userId, cId, agentId, version,
      });

      const result = await buildAgentPackage(userId, cId, agentId, version, resolveServiceContext(req));
      res.status(200).json({ success: true, ...result });
    }),
  },
  {
    path: "/cleanup-build-artifacts",
    method: "post",
    handler: asyncHandler(async (req, res) => {
      const { userId, cId } = req.body || {};
      const logId = `computer:${userId}:${cId}`;

      log(logId, "INFO", "Cleanup build artifacts request", {
        userId, cId,
      });

      const result = await cleanupBuildArtifacts(userId, cId, resolveServiceContext(req));
      res.status(200).json({ success: true, ...result });
    }),
  },
];

routes.forEach((route) => {
  if (route.middleware) {
    // 如果有中间件，先注册中间件再注册处理器
    computerRouter[route.method](route.path, route.middleware, route.handler);
  } else if (route.customHandler) {
    // 对于有自定义处理器的路由
    const middlewares = [];

    // 先添加multer中间件
    if (route.handler) {
      middlewares.push(route.handler);
    }

    // 再添加文件名解码中间件（如果有）
    if (route.decodeMiddleware) {
      middlewares.push(route.decodeMiddleware);
    }

    // 添加错误处理中间件
    middlewares.push(multerErrorHandler);

    // 最后添加自定义处理器
    middlewares.push(route.customHandler);

    // 注册所有中间件
    computerRouter[route.method](route.path, ...middlewares);
  } else {
    // 普通路由直接注册处理器
    computerRouter[route.method](route.path, route.handler);
  }
});

export default computerRouter;


