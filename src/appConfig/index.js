// 应用配置模块（ESM）：环境变量与运行时配置，与 src/config 的 Swagger 等区分
import path from "path";
import fs from "fs";
import os from "os";
import { fileURLToPath } from "url";
import dotenv from "dotenv";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
dotenv.config();

/** 解析日志根目录：若配置的路径无法创建（如本机无 /app），则回退到系统临时目录 */
function resolveLogBaseDir() {
  const raw = process.env.LOG_BASE_DIR;
  const fallback = path.join(os.tmpdir(), "nuwax-file-server", "project_logs");
  if (!raw) return fallback;
  try {
    fs.mkdirSync(raw, { recursive: true });
    return raw;
  } catch (_) {
    try {
      fs.mkdirSync(fallback, { recursive: true });
    } catch (__) {}
    return fallback;
  }
}

// 获取环境变量，默认为 development
const env = process.env.NODE_ENV || "development";

// 加载环境变量文件（env 位于 appConfig 同级目录：src/env.* 或 dist/env.*）
function loadEnvFile(envName) {
  const envFile = path.join(__dirname, "..", `env.${envName}`);
  if (fs.existsSync(envFile)) {
    dotenv.config({ path: envFile });
    console.log(`Environment configuration file env.${envName} loaded`);
  } else {
    const message = `Environment configuration file env.${envName} does not exist, please create the corresponding environment configuration file and try again`;
    console.error(message);
    throw new Error(message);
  }
}

// 加载对应环境的配置文件
loadEnvFile(env);

// 从环境变量构建配置对象
const config = {
  NODE_ENV: env,
  PORT: parseInt(process.env.PORT),

  // 部署模式: "docker-compose" (默认) 或 "k8s"
  // docker-compose: 使用 symlink + 模板缓存策略（本地磁盘 node_modules）
  // k8s: 不使用 symlink，node_modules 直接放 workspace（JuiceFS 跨节点共享）
  DEPLOYMENT_MODE: process.env.DEPLOYMENT_MODE || "docker-compose",
  // restart-dev 快路径开关 (k8s 烤入, 见 rcoder-k8s 镜像构建 --build-arg FAST_RESTART_ENABLED=true)。
  // 开启后: 跳过 rm -rf node_modules + 保留 lockfile, 改由 pnpm install 增量 reconcile
  // (installDependencies 内的 preflightCleanNodeModules 负责外科式坏态修复, 无需粗暴全删)。
  // 默认 false → docker-compose 行为不变。
  FAST_RESTART_ENABLED:
    process.env.FAST_RESTART_ENABLED?.toLowerCase() === "true",
  INIT_PROJECT_NAME_REACT:
    process.env.INIT_PROJECT_NAME_REACT || "react-vite-template",
  INIT_PROJECT_NAME_VUE3:
    process.env.INIT_PROJECT_NAME_VUE3 || "vue3-vite-template",
  INIT_PROJECT_DIR: process.env.INIT_PROJECT_DIR,
  PROJECT_SOURCE_DIR: process.env.PROJECT_SOURCE_DIR,
  DIST_TARGET_DIR: process.env.DIST_TARGET_DIR,
  UPLOAD_PROJECT_DIR: process.env.UPLOAD_PROJECT_DIR,
  MAX_BUILD_CONCURRENCY: process.env.MAX_BUILD_CONCURRENCY
    ? parseInt(process.env.MAX_BUILD_CONCURRENCY, 10)
    : undefined,
  MAX_INLINE_FILE_SIZE_BYTES: process.env.MAX_INLINE_FILE_SIZE_BYTES
    ? parseInt(process.env.MAX_INLINE_FILE_SIZE_BYTES, 10)
    : undefined,
  UPLOAD_MAX_FILE_SIZE_BYTES: process.env.UPLOAD_MAX_FILE_SIZE_BYTES
    ? parseInt(process.env.UPLOAD_MAX_FILE_SIZE_BYTES, 10)
    : undefined,
  UPLOAD_ALLOWED_EXTENSIONS: process.env.UPLOAD_ALLOWED_EXTENSIONS
    ? process.env.UPLOAD_ALLOWED_EXTENSIONS.split(",")
        .map((s) => s.trim().toLowerCase())
        .filter(Boolean)
    : [],
  UPLOAD_SINGLE_FILE_SIZE_BYTES: process.env.UPLOAD_SINGLE_FILE_SIZE_BYTES
    ? parseInt(process.env.UPLOAD_SINGLE_FILE_SIZE_BYTES, 10)
    : undefined,
  DOWNLOAD_MAX_FILE_SIZE_BYTES: process.env.DOWNLOAD_MAX_FILE_SIZE_BYTES
    ? parseInt(process.env.DOWNLOAD_MAX_FILE_SIZE_BYTES, 10)
    : undefined,
  REQUEST_BODY_LIMIT: process.env.REQUEST_BODY_LIMIT,
  TRAVERSE_EXCLUDE_DIRS: process.env.TRAVERSE_EXCLUDE_DIRS
    ? process.env.TRAVERSE_EXCLUDE_DIRS.split(",")
        .map((s) => s.trim())
        .filter(Boolean)
    : [],
  BACKUP_TRAVERSE_EXCLUDE_FILES: process.env.BACKUP_TRAVERSE_EXCLUDE_FILES
    ? process.env.BACKUP_TRAVERSE_EXCLUDE_FILES.split(",")
        .map((s) => s.trim())
        .filter(Boolean)
    : [],
  CONTENT_TRAVERSE_EXCLUDE_FILES: process.env.CONTENT_TRAVERSE_EXCLUDE_FILES
    ? process.env.CONTENT_TRAVERSE_EXCLUDE_FILES.split(",")
        .map((s) => s.trim())
        .filter(Boolean)
    : [],
  INLINE_IMAGE_EXTENSIONS: process.env.INLINE_IMAGE_EXTENSIONS
    ? process.env.INLINE_IMAGE_EXTENSIONS.split(",")
        .map((s) => s.trim().toLowerCase())
        .filter(Boolean)
    : [],
  TOP_LEVEL_NOISE_PATTERNS: process.env.TOP_LEVEL_NOISE_PATTERNS
    ? process.env.TOP_LEVEL_NOISE_PATTERNS.split(",")
        .map((s) => s.trim())
        .filter(Boolean)
    : [],
  LOG_BASE_DIR: resolveLogBaseDir(),
  LOG_LEVEL: process.env.LOG_LEVEL
    ? process.env.LOG_LEVEL.toLowerCase()
    : undefined,
  LOG_PREFIX_API: process.env.LOG_PREFIX_API,
  LOG_PREFIX_BUILD: process.env.LOG_PREFIX_BUILD,
  LOG_CONSOLE_ENABLED:
    typeof process.env.LOG_CONSOLE_ENABLED === "string"
      ? process.env.LOG_CONSOLE_ENABLED.toLowerCase() === "true"
      : undefined,
  LOG_CACHE_ENABLED:
    typeof process.env.LOG_CACHE_ENABLED === "string"
      ? process.env.LOG_CACHE_ENABLED.toLowerCase() === "true"
      : undefined,
  LOG_CACHE_DURATION: process.env.LOG_CACHE_DURATION
    ? parseInt(process.env.LOG_CACHE_DURATION, 10)
    : undefined,
  LOG_CACHE_MAX_ENTRIES: process.env.LOG_CACHE_MAX_ENTRIES
    ? parseInt(process.env.LOG_CACHE_MAX_ENTRIES, 10)
    : undefined,
  LOG_CACHE_MAX_FILE_SIZE: process.env.LOG_CACHE_MAX_FILE_SIZE
    ? parseInt(process.env.LOG_CACHE_MAX_FILE_SIZE, 10)
    : undefined,
  DEV_SERVER_PORT_TIMEOUT: process.env.DEV_SERVER_PORT_TIMEOUT
    ? parseInt(process.env.DEV_SERVER_PORT_TIMEOUT, 10)
    : undefined,
  DEV_SERVER_STOP_TIMEOUT: process.env.DEV_SERVER_STOP_TIMEOUT
    ? parseInt(process.env.DEV_SERVER_STOP_TIMEOUT, 10)
    : undefined,
  DEV_SERVER_STOP_CHECK_INTERVAL: process.env.DEV_SERVER_STOP_CHECK_INTERVAL
    ? parseInt(process.env.DEV_SERVER_STOP_CHECK_INTERVAL, 10)
    : undefined,
  DEV_SERVER_STOP_MAX_ATTEMPTS: process.env.DEV_SERVER_STOP_MAX_ATTEMPTS
    ? parseInt(process.env.DEV_SERVER_STOP_MAX_ATTEMPTS, 10)
    : undefined,
  COMPUTER_WORKSPACE_DIR: process.env.COMPUTER_WORKSPACE_DIR,
  COMPUTER_LOG_DIR: process.env.COMPUTER_LOG_DIR,
  // per-agent 卷的属主（rcoder 建 agent 容器时注入）。非空即"单用户卷视角"：COMPUTER_WORKSPACE_DIR
  // 就是该用户的家目录，没有 {userId} 这一层。与 Rust 版 file-server 用同一个变量；未设置即共享卷形态。
  RCODER_AGENT_BOUND_USER_ID: (process.env.RCODER_AGENT_BOUND_USER_ID || "").trim(),
  // userapp 项目专用目录：工作空间 {USERAPP_WORKSPACE_DIR}/{appId}，日志直接使用 {USERAPP_LOG_DIR}（已按 appId 挂载）
  USERAPP_WORKSPACE_DIR: process.env.USERAPP_WORKSPACE_DIR,
  USERAPP_LOG_DIR: process.env.USERAPP_LOG_DIR,
  CLI_SERVICE_NAME: "nuwax-file-server",
  CLI_PID_DIR: process.env.CLI_PID_DIR || (
    process.platform === "win32"
      ? path.join(process.env.TEMP || "", "nuwax-file-server")
      : path.join("/tmp", "nuwax-file-server")
  ),
  CLI_PID_FILE: "server.pid",
  CLI_STOP_TIMEOUT: process.env.CLI_STOP_TIMEOUT
    ? parseInt(process.env.CLI_STOP_TIMEOUT, 10)
    : 30000,
  CLI_CHECK_INTERVAL: process.env.CLI_CHECK_INTERVAL
    ? parseInt(process.env.CLI_CHECK_INTERVAL, 10)
    : 500,
  CLI_LOG_DIR: process.env.CLI_LOG_DIR || (
    process.platform === "win32"
      ? path.join(process.env.TEMP || "", "nuwax-file-server", "logs")
      : path.join("/tmp", "nuwax-file-server", "logs")
  ),
  CLI_IS_WINDOWS: process.platform === "win32",
  GIT_DEFAULT_AUTHOR_NAME: process.env.GIT_DEFAULT_AUTHOR_NAME || "Nuwax File Server",
  GIT_DEFAULT_AUTHOR_EMAIL: process.env.GIT_DEFAULT_AUTHOR_EMAIL || "git@nuwax.local",
  GIT_AUTO_GITIGNORE:
    process.env.GIT_AUTO_GITIGNORE?.toLowerCase() === "false" ? false : true,
  GIT_GITIGNORE_ENTRIES: process.env.GIT_GITIGNORE_ENTRIES
    ? process.env.GIT_GITIGNORE_ENTRIES.split("|").map((s) => s.trim()).filter(Boolean)
    : ["node_modules/", ".pnpm-store/", "dist/", "build/", ".idea/", ".vscode/", ".DS_Store", ".npmrc", ".agents/", ".claude/", ".opencode/", ".nuwax-harness/", ".agent-store/", ".tmp/", ".logs/", "pnpm-lock.yaml", "yarn.lock", "package-lock.json"],
  GIT_ENABLED: process.env.GIT_ENABLED?.toLowerCase() === "true",
  // 全部 git 操作优先使用本机原生 git；仅本机无 git 时回退 isomorphic-git；false 时强制 isomorphic-git
  GIT_USE_NATIVE: process.env.GIT_USE_NATIVE?.toLowerCase() === "false" ? false : true,
  BASH_PATH: process.env.BASH_PATH || "",
  ZIP_WORKSPACE_EXCLUDE: process.env.ZIP_WORKSPACE_EXCLUDE
    ? process.env.ZIP_WORKSPACE_EXCLUDE.split(",")
        .map((s) => s.trim())
        .filter(Boolean)
    : [".git", ".tmp", ".claude", ".agents", ".nuwax-harness", ".opencode", ".agent-store", ".logs", ".npmrc", "__pycache__", "node_modules", "dist", "pnpm-lock.yaml", "yarn.lock", "package-lock.json"],
};

/**
 * 校验配置项之间的约束（Fail Fast：启动即报错，好过运行期读错目录）。
 * @param {object} cfg 配置对象
 * @throws {Error} 声明了卷属主却没有工作区根——单用户卷视角无处落地
 */
export function validateConfig(cfg) {
  if (cfg.RCODER_AGENT_BOUND_USER_ID && !cfg.COMPUTER_WORKSPACE_DIR) {
    throw new Error(
      "RCODER_AGENT_BOUND_USER_ID is set but COMPUTER_WORKSPACE_DIR is empty: the single-user volume view needs the workspace root"
    );
  }
}

try {
  validateConfig(config);
} catch (error) {
  console.error(`Invalid configuration: ${error.message}`);
  throw error;
}

export default config;
