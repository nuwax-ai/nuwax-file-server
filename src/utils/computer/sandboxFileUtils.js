import fs from "fs";
import path from "path";
import archiver from "archiver";
import { lookup as lookupMimeType } from "mime-types";
import { isBinaryFile } from "isbinaryfile";
import config from "../../appConfig/index.js";
import { log } from "../log/logUtils.js";
import { ValidationError, SystemError } from "../error/errorHandler.js";
import { escapesRoot } from "./computerFileUtils.js";
import { toDisplayPath, validateEntryName } from "./fsBrowserUtils.js";
import { movePath } from "../common/fileSystemUtils.js";

/**
 * 沙箱文件管理（云电脑管理界面，/api/sandbox-files）核心逻辑。
 *
 * 路径模型：管理根目录 SANDBOX_FILE_ROOT_DIR（云沙箱容器与个人电脑共用，默认 /home/user），
 * 所有接口的 path 均为相对根目录的相对路径（分隔符统一 /），两道边界：
 *   - 字面级（resolveSandboxPath）：拒绝绝对路径与 .. 片段，解析结果必须落在根内；
 *   - realpath 级（escapesRoot，与 computer 域同一守卫）：路径上任一符号链接解析后越出根的按非法路径处理；
 *     写入尚不存在的目标时检查最近的存在祖先（link -> /etc 后写 link/x 的中段逃逸）。
 * 受保护条目（SANDBOX_FILE_PROTECTED_ENTRIES，任意层级按名匹配）：harness 内部目录，默认隐藏，禁止删除 / 重命名 /
 * 移动 / 覆盖 / 向其内写入，也不可经文件管理读取（list 进目录 / stat / download / content / search 起点一律 PROTECTED，
 * 上传暂存目录 .tmp/uploads 与可能含 harness 配置的 .claude 因此不外露）；仅在 showHidden 的列表里可见（知其存在、不可操作）。
 * 与 computer 域（userId/cId 会话工作区）、fs 浏览（绝对路径、目录选择弹窗）互不耦合。
 *
 * 已知残差——Symlink TOCTOU：realpath 校验与真正 writeFile / link / sendFile 之间有窗口，同机进程可在校验后替换路径中的链接。
 * 不处理的原因：file-server 与 agent 同用户跑在用户自己的沙箱容器内，能在沙箱内执行代码者本就能直接读写整棵树、绕过本模块，
 * realpath 校验防御的是"API 入参路径穿越"（前端 / 网关传入恶意路径），不是同机恶意进程；Node 也不暴露 openat2(RESOLVE_BENEATH)，
 * O_NOFOLLOW 只保护末段且会破坏界内符号链接的正常写入。鉴权：x-api-key 由容器入口层校验、沙箱归属在 Java 网关，
 * file-server 本身不鉴权（与其他接口一致），由运维保证仅内网可达。
 *
 * 错误约定：用户可纠正的错误一律 ValidationError，details.code 为稳定业务码
 * （ILLEGAL_PATH / ROOT_FORBIDDEN / PROTECTED / EEXIST / ENOENT / ENOTDIR / EISDIR / CYCLE / TOO_LARGE / TOO_MANY_FILES /
 *   UNSUPPORTED_TYPE / BINARY_FILE / INVALID_PARAM / IO_ERROR），前端按 code 分支提示；
 * 批量操作（move/copy/delete/upload）逐项返回结果，单项失败不影响其他项。
 * 落盘语义：reject / rename 策略下文件落盘为独占创建（link + 删源，不支持硬链接的文件系统退回 COPYFILE_EXCL），
 * 并发写同名目标不会静默互相覆盖；overwrite 为覆盖语义（先删后写）。
 */

const LOG_ID = "sandbox-files";

/** 逐条目 lstat/stat 的并发上限：libuv 线程池默认仅 4 线程，无限并发会挤占全局 FS 配额（与 computer 域 FILE_META_CONCURRENCY 同值） */
const STAT_CONCURRENCY = 8;
/** 目录子项计数截断上限：达到即停，值语义为 ≥上限（与 computer 域 FILE_META_CHILD_COUNT_LIMIT 同口径） */
const CHILD_COUNT_LIMIT = 1000;
/** 搜索：最多访问条目数 / 缺省最多返回条目数 / 耗时上限（毫秒） */
const SEARCH_MAX_VISIT = 20000;
const SEARCH_DEFAULT_LIMIT = 200;
const SEARCH_TIMEOUT_MS = 3000;
const CONFLICT_POLICIES = ["reject", "overwrite", "rename"];
/** 相对路径入参长度护栏（path.normalize 不需要，但无上限的入参不该进 FS 层） */
const MAX_PATH_INPUT_LENGTH = 4096;
/** 批量接口（move / copy / delete / download-multi）单次 paths 上限：顺序执行的大批量会长期占住请求与磁盘 IO */
const MAX_BATCH_PATHS = 1000;
/** zip 打包条目数上限：千万级小文件的清单本身就能撑爆内存，体积上限之外单独设限 */
const ZIP_MAX_ENTRIES = 200000;

const LEADING_SEP_RE = process.platform === "win32" ? /^[\/\\]+/ : /^\/+/;

// ---------------------------------------------------------------------------
// 基础工具
// ---------------------------------------------------------------------------

/** 管理根目录（每次调用读取配置，便于测试切换根目录） */
export function sandboxRoot() {
  const root = config.SANDBOX_FILE_ROOT_DIR;
  if (!root) {
    throw new SystemError("SANDBOX_FILE_ROOT_DIR is not configured");
  }
  return path.resolve(root);
}

/** 上传暂存目录：放在根目录的受保护条目 .tmp 下——与最终落盘位置同一文件系统，link / rename 零拷贝 */
export function sandboxUploadTempDir() {
  return path.join(sandboxRoot(), ".tmp", "uploads");
}

/** 带稳定业务 code 的参数错误（error.code 取 details.code，前端据此分支提示） */
function invalid(message, code, details = {}) {
  return new ValidationError(message, { ...details, code });
}

/**
 * 条目名单段名校验（复用 fs 浏览的 validateEntryName：拒绝分隔符 / 相对段 / NUL / 超长），
 * 其原生 ValidationError 无业务码，这里补 INVALID_PARAM 保持本模块错误信封一致。
 */
function safeEntryName(name, field) {
  let value;
  try {
    value = validateEntryName(name, field);
  } catch (error) {
    throw invalid(error.message, "INVALID_PARAM", { ...(error.details || {}), field });
  }
  // 本模块自己的校验已带业务码，直接透出
  return assertPortableEntryName(value, field);
}

/** Windows 保留设备名（含带扩展名形态，如 NUL.txt）：创建会落到设备而非文件 */
const WINDOWS_RESERVED_NAME_RE = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i;

/**
 * 可移植文件名护栏（仅 win32 生效，POSIX 下这些都是合法文件名）：
 * - 保留设备名 CON/PRN/AUX/NUL/COM1-9/LPT1-9：mkdir("NUL") 不会得到叫 NUL 的文件，列表回显与实际错乱
 * - 尾部点或空格（"a." / "a "）：Win32 API 静默去掉，创建的名字与请求不一致
 * @param {string} name 已通过单段名校验的名字
 * @param {string} field 字段名
 * @param {NodeJS.Platform} [platform] 平台（测试注入）
 */
export function assertPortableEntryName(name, field, platform = process.platform) {
  if (platform === "win32" && (WINDOWS_RESERVED_NAME_RE.test(name) || /[. ]$/.test(name))) {
    throw invalid(`Windows 不允许的文件名: ${name}`, "INVALID_PARAM", { field, entry: name });
  }
  return name;
}

/** 相对路径回显：分隔符统一 /、去掉前导 /，根目录回显空串 */
function displayRel(relPath) {
  return toDisplayPath(relPath == null ? "" : String(relPath)).replace(LEADING_SEP_RE, "");
}

/** 绝对路径 → 相对根的正斜杠路径（根自身为空串） */
function toRelativePath(rootDir, absPath) {
  const rel = toDisplayPath(path.relative(rootDir, absPath));
  return rel === "." ? "" : rel;
}

/** 拼接相对路径段（entry.name 来自 readdir，不含宿主分隔符；POSIX 下含 '\' 的名字会被 toDisplayPath 归一，见 validateEntryName 的拒绝规则） */
function joinRel(dirRel, name) {
  return dirRel ? `${dirRel}/${name}` : name;
}

/** 提取小写扩展名（不含点；无扩展名返回空串） */
function extensionOf(name) {
  const ext = path.extname(name).replace(/^\./, "").toLowerCase();
  return ext || "";
}

/** 在线预览需要的显式媒体类型：mime-types 3 把 .mp4 归为 application/mp4，Safari 的 <video> 不认，须给 video/mp4 */
const CONTENT_TYPE_OVERRIDES = { mp4: "video/mp4", m4v: "video/mp4" };

/** 条目 Content-Type：扩展名查表（零 syscall），未知类型回落 application/octet-stream */
export function contentTypeFor(name) {
  return CONTENT_TYPE_OVERRIDES[extensionOf(name)] || lookupMimeType(name) || "application/octet-stream";
}

/** readdir 之后条目被并发删除 / 变不可访问：列表与搜索场景按"消失"处理，不拖垮整个请求 */
function isVanishedEntryError(error) {
  return error && (error.code === "ENOENT" || error.code === "ENOTDIR" || error.code === "EACCES" || error.code === "EPERM");
}

/**
 * 排序 collation 固定为 zh-Hans-CN：容器通常不设 LANG，Node 默认 en-US 下中文按码点排序，与云电脑桌面
 * （Windows 资源管理器 zh-CN 按拼音）不一致且随部署环境漂移。zh collation 下顺序为 数字 < 汉字（拼音）< 拉丁字母。
 */
const SORT_LOCALE = "zh-Hans-CN";

/**
 * 预建 collator 复用：String.prototype.localeCompare 带 locale/options 时每次比较都构造一个 Intl.Collator，
 * 2200 个名字排序实测 34ms（占列表总耗时约 3/4），预建后 1.2ms。排序结果完全一致。
 */
const SORT_COLLATOR = new Intl.Collator(SORT_LOCALE, { sensitivity: "base", numeric: true });

/** 目录在前、名称自然排序（大小写不敏感、数字感知） */
function compareEntries(a, b) {
  if (a.isDir !== b.isDir) {
    return a.isDir ? -1 : 1;
  }
  return SORT_COLLATOR.compare(a.name, b.name);
}

/** 隐藏条目（. 开头）；列表默认不返回，showHidden 时返回并由前端置灰 */
function isHiddenEntry(name) {
  return name.startsWith(".");
}

/** 受保护条目命中（按名、任意层级）：Windows 文件名不区分大小写，忽略大小写匹配 */
function isProtectedEntry(name) {
  const list = config.SANDBOX_FILE_PROTECTED_ENTRIES || [];
  return process.platform === "win32"
    ? list.some((item) => item.toLowerCase() === name.toLowerCase())
    : list.includes(name);
}

/** 限量并发映射，结果按下标写入保持与输入同序（语义同 computerFileUtils.mapPoolOrdered，就近实现避免跨模块耦合） */
async function mapPool(items, concurrency, fn) {
  const results = new Array(items.length);
  const limit = Math.max(1, Math.min(concurrency, items.length));
  let next = 0;
  await Promise.all(
    Array.from({ length: limit }, async () => {
      while (true) {
        const i = next++;
        if (i >= items.length) return;
        results[i] = await fn(items[i], i);
      }
    })
  );
  return results;
}

/** 严格十进制非负整数解析（拒绝 Number() 宽松接受的 "0x3"/"1e1"/" 3 "，与 computer 域同口径） */
function parseDecimalInt(value) {
  return /^\d+$/.test(String(value)) ? parseInt(String(value), 10) : NaN;
}

/** 列表/搜索 type 归一：缺省/空/all 不过滤；file/dir(directory) 过滤；非法值直接报参数错误 */
function normalizeType(type) {
  const raw = type == null ? "" : String(type).trim().toLowerCase();
  if (!raw || raw === "all") {
    return "all";
  }
  if (raw === "file") {
    return "file";
  }
  if (raw === "dir" || raw === "directory") {
    return "dir";
  }
  throw invalid("type 仅支持 file/dir/all", "INVALID_PARAM", { field: "type", value: type });
}

/** 冲突策略归一：请求未传取配置；非法值直接报参数错误（不静默回落——覆盖是破坏性操作） */
function normalizeConflictPolicy(policy) {
  const raw = policy == null || policy === "" ? config.SANDBOX_FILE_CONFLICT_POLICY : String(policy);
  const normalized = String(raw).trim().toLowerCase();
  if (!CONFLICT_POLICIES.includes(normalized)) {
    throw invalid(`conflictPolicy 仅支持 ${CONFLICT_POLICIES.join("/")}`, "INVALID_PARAM", {
      field: "conflictPolicy",
      value: policy,
    });
  }
  return normalized;
}

/** 批量 paths 形状校验：非空数组且不超过 MAX_BATCH_PATHS */
function assertBatchPaths(paths, field = "paths") {
  if (!Array.isArray(paths) || paths.length === 0) {
    throw invalid(`${field} 必须为非空数组`, "INVALID_PARAM", { field });
  }
  if (paths.length > MAX_BATCH_PATHS) {
    throw invalid(`${field} 单次最多 ${MAX_BATCH_PATHS} 条`, "INVALID_PARAM", { field, count: paths.length });
  }
}

// ---------------------------------------------------------------------------
// 路径边界
// ---------------------------------------------------------------------------

/**
 * 相对路径 → 根内绝对路径（字面级）。
 * 空白 / "." / "/" → 根目录；拒绝：NUL、超长、绝对路径（含前导 /，Windows 盘符 / UNC）、含 .. 片段、解析后越出根。
 * 前端回传的 path 来自本模块响应（相对根、无前导 /），不接受绝对形态——fail-close 优于静默改写。
 * 名称原样使用不 trim（POSIX 下首尾空格是合法文件名字符），仅以 trim 判空白。
 * @param {string} rootDir 管理根目录
 * @param {unknown} relPath 相对路径入参
 * @param {string} [field] 入参字段名（错误提示用）
 * @returns {string} 绝对路径
 */
export function resolveSandboxPath(rootDir, relPath, field = "path") {
  const raw = relPath == null ? "" : String(relPath);
  const resolvedRoot = path.resolve(rootDir);
  const blank = raw.trim();
  if (!blank || blank === "." || blank === "/") {
    return resolvedRoot;
  }
  if (raw.includes("\0") || raw.length > MAX_PATH_INPUT_LENGTH) {
    throw invalid("path 非法，不允许越出管理根目录", "ILLEGAL_PATH", { field, path: relPath });
  }
  const normalized = path.normalize(raw).replace(LEADING_SEP_RE, "");
  if (!normalized || normalized === ".") {
    return resolvedRoot;
  }
  if (path.isAbsolute(raw) || normalized.split(path.sep).includes("..")) {
    throw invalid("path 非法，不允许越出管理根目录", "ILLEGAL_PATH", { field, path: relPath });
  }
  const abs = path.resolve(resolvedRoot, normalized);
  if (abs !== resolvedRoot && !abs.startsWith(resolvedRoot + path.sep)) {
    throw invalid("path 非法，不允许越出管理根目录", "ILLEGAL_PATH", { field, path: relPath });
  }
  return abs;
}

/** realpath 级根边界（读/写通用）：路径上任一符号链接解析后越出根即拒绝 */
async function assertWithinRootReal(rootDir, absPath, field, echo) {
  if (await escapesRoot(rootDir, absPath)) {
    throw invalid("path 非法，不允许越出管理根目录", "ILLEGAL_PATH", { field, path: echo });
  }
}

/** 路径上任一段命中受保护条目即拒绝（如 .claude/skills 改名、向 .tmp 内上传） */
function assertNoProtectedSegments(rootDir, absPath, field, echo) {
  const hit = toRelativePath(rootDir, absPath).split("/").filter(Boolean).find(isProtectedEntry);
  if (hit) {
    throw invalid(`受保护条目，禁止操作: ${hit}`, "PROTECTED", { field, path: echo, entry: hit });
  }
}

/**
 * 写入目标的根边界：目标可能尚不存在（escapesRoot 对不存在的路径按未越界放行），
 * 因此对最近的存在祖先做 realpath 判定——拦住 "link -> /etc 后写 link/x" 的中段逃逸。
 */
async function assertWritableTarget(rootDir, targetAbs, field, echo) {
  let current = targetAbs;
  while (true) {
    try {
      await fs.promises.lstat(current);
      break;
    } catch (error) {
      if (error.code !== "ENOENT") {
        throw error;
      }
      const parent = path.dirname(current);
      if (parent === current) {
        break;
      }
      current = parent;
    }
  }
  await assertWithinRootReal(rootDir, current, field, echo);
}

/** 目标必须是已存在的目录（含 realpath 边界）。先查存在性再做 realpath：根目录缺失时报"目录不存在"而非误报越界 */
async function assertExistingDir(rootDir, absPath, field, echo) {
  let stat;
  try {
    stat = await fs.promises.stat(absPath);
  } catch (error) {
    if (error.code === "ENOENT" || error.code === "ENOTDIR") {
      throw invalid("目录不存在", "ENOENT", { field, path: echo });
    }
    throw error;
  }
  if (!stat.isDirectory()) {
    throw invalid("path 必须是目录", "ENOTDIR", { field, path: echo });
  }
  await assertWithinRootReal(rootDir, absPath, field, echo);
}

/**
 * 变更类操作的目标解析：根内、非根目录本身、路径上无受保护条目、realpath 级未越界。
 * 不检查存在性（rename 目标等场景需要不存在），由调用方按需 lstat。
 * @param {string} rootDir
 * @param {unknown} relPath
 * @param {{leafSymlinkOk?: boolean}} [opts] 叶子是符号链接时只校验父目录边界：删除 / 重命名 / 移动 / 复制
 *   作用于链接本体（rm / rename / cp 均不跟随），不触碰目标；缺省对叶子本身做 realpath 校验（写内容等会跟随链接的操作）
 * @returns {Promise<{abs: string, rel: string}>}
 */
async function resolveMutablePath(rootDir, relPath, { leafSymlinkOk = false } = {}) {
  const abs = resolveSandboxPath(rootDir, relPath);
  const rel = toRelativePath(rootDir, abs);
  if (abs === path.resolve(rootDir)) {
    throw invalid("不能对管理根目录执行该操作", "ROOT_FORBIDDEN", { field: "path", path: relPath });
  }
  assertNoProtectedSegments(rootDir, abs, "path", rel);
  let leafIsSymlink = false;
  if (leafSymlinkOk) {
    try {
      leafIsSymlink = (await fs.promises.lstat(abs)).isSymbolicLink();
    } catch (error) {
      if (error.code !== "ENOENT") {
        throw error;
      }
      // 叶子不存在：按常规路径校验（调用方随后报 ENOENT）
    }
  }
  if (leafIsSymlink) {
    // 链接本体可操作，但它必须位于根内：父目录按 realpath 校验（父目录为界外链接时，删"其下的链接"就是在界外删文件）
    await assertWithinRootReal(rootDir, path.dirname(abs), "path", rel);
  } else {
    await assertWithinRootReal(rootDir, abs, "path", rel);
  }
  return { abs, rel };
}

/** 条目必须存在（lstat，不跟随链接：悬空链接也算存在的条目，可被删除） */
async function lstatExisting(absPath, rel, field = "path") {
  try {
    return await fs.promises.lstat(absPath);
  } catch (error) {
    if (error.code === "ENOENT") {
      throw invalid(`条目不存在: ${rel}`, "ENOENT", { field, path: rel });
    }
    if (error.code === "ENOTDIR") {
      throw invalid("path 必须是目录", "ENOTDIR", { field, path: rel });
    }
    throw error;
  }
}

/** lstat 存在性探测（不抛错）：预检重名 / 冲突用 */
async function pathExists(absPath) {
  try {
    await fs.promises.lstat(absPath);
    return true;
  } catch (error) {
    if (error.code === "ENOENT") {
      return false;
    }
    throw error;
  }
}

/**
 * 按冲突策略确定最终落盘路径（目标不存在时原样返回）。
 * - reject：已存在即报错（EEXIST）
 * - overwrite：先移除已存在的文件/目录，落原路径（受保护条目由调用方在进入本函数前拦截）；
 *   仅允许同类覆盖（文件覆盖文件、目录覆盖目录）——同名文件顶替整棵目录树几乎不会是用户本意，
 *   类型不同按 EISDIR / ENOTDIR 拒绝（rename 策略自动改名不受此限）
 * - rename：自动改名 "name (2)"、"name (3)"…（文件在扩展名前插入；目录名中的点不作扩展名）
 * 目标存在性用 lstat 预检：POSIX rename 指向已存在的空目录会静默替换，预检保证跨平台一致的报错口径。
 * @param {string} targetAbs 期望落盘路径
 * @param {"reject"|"overwrite"|"rename"} policy
 * @param {{isDir?: boolean, field?: string}} [opts] isDir 为源（即将落盘的条目）的类型
 * @returns {Promise<{abs: string, overwritten: boolean, renamed: boolean}>}
 */
async function resolveConflictTarget(targetAbs, policy, { isDir = false, field = "path" } = {}) {
  const existed = await pathExists(targetAbs);
  if (!existed) {
    return { abs: targetAbs, overwritten: false, renamed: false };
  }
  if (policy === "reject") {
    throw invalid(`同名条目已存在: ${path.basename(targetAbs)}`, "EEXIST", { field, path: path.basename(targetAbs) });
  }
  if (policy === "overwrite") {
    // lstat 判型：目标是目录链接时 rm 只删链接本体，按"非目录"放行给文件源覆盖是安全的
    const targetIsDir = (await fs.promises.lstat(targetAbs)).isDirectory();
    if (targetIsDir !== isDir) {
      const name = path.basename(targetAbs);
      throw invalid(
        targetIsDir ? `不能覆盖: ${name} 是目录，不能用文件覆盖` : `不能覆盖: ${name} 是文件，不能用目录覆盖`,
        targetIsDir ? "EISDIR" : "ENOTDIR",
        { field, path: name }
      );
    }
    await fs.promises.rm(targetAbs, { recursive: true, force: true });
    return { abs: targetAbs, overwritten: true, renamed: false };
  }
  const dir = path.dirname(targetAbs);
  const full = path.basename(targetAbs);
  const ext = isDir ? "" : path.extname(full);
  const base = ext ? full.slice(0, -ext.length) : full;
  for (let i = 2; i < 10000; i += 1) {
    const candidate = path.join(dir, `${base} (${i})${ext}`);
    if (!(await pathExists(candidate))) {
      return { abs: candidate, overwritten: false, renamed: true };
    }
  }
  throw invalid("无法确定不重名的目标路径", "EEXIST", { field, path: targetAbs });
}

/** 文件系统不支持硬链接时的 errno（FAT/exFAT、部分 overlay/网络文件系统）：退回独占复制 */
const LINK_UNSUPPORTED_CODES = new Set(["EXDEV", "EPERM", "EACCES", "ENOTSUP", "EOPNOTSUPP", "ENOSYS", "EINVAL", "EMLINK"]);

/**
 * 独占落盘（目标必须不存在）：硬链接 + 删源，同文件系统零拷贝且原子——link 在目标已存在时失败 EEXIST，
 * 两个并发写者不会像 rename 那样静默互相覆盖。文件系统不支持硬链接时退回 COPYFILE_EXCL 独占复制（跨设备亦可）。
 * @param {string} srcAbs 源文件（上传暂存文件 / 待移动的文件）
 * @param {string} destAbs 目标路径（调用方已做边界与保护校验）
 */
async function placeExclusive(srcAbs, destAbs) {
  try {
    await fs.promises.link(srcAbs, destAbs);
  } catch (error) {
    if (error.code === "EEXIST") {
      throw error;
    }
    if (!LINK_UNSUPPORTED_CODES.has(error.code)) {
      throw error;
    }
    await fs.promises.copyFile(srcAbs, destAbs, fs.constants.COPYFILE_EXCL);
  }
  await fs.promises.unlink(srcAbs);
}

/**
 * 按冲突策略独占落盘：reject 目标已存在即 EEXIST；rename 自动改名，若并发写者抢占了同名候选则换下一个候选重试。
 * 存在性预检（resolveConflictTarget）与真正落盘之间有竞态窗口，独占落盘把窗口内的冲突变成可重试的 EEXIST 而不是静默覆盖。
 * @param {string} srcAbs
 * @param {string} targetAbs
 * @param {"reject"|"rename"} policy
 * @param {{field?: string}} [opts]
 * @returns {Promise<{abs: string, overwritten: boolean, renamed: boolean}>}
 */
async function placeExclusively(srcAbs, targetAbs, policy, { field = "path" } = {}) {
  for (let attempt = 0; attempt < 50; attempt += 1) {
    const final = await resolveConflictTarget(targetAbs, policy, { isDir: false, field });
    try {
      await placeExclusive(srcAbs, final.abs);
      return final;
    } catch (error) {
      if (error.code !== "EEXIST") {
        throw error;
      }
      // reject：预检之后被并发写者抢先创建，按"同名已存在"上报
      if (policy !== "rename") {
        throw invalid(`同名条目已存在: ${path.basename(targetAbs)}`, "EEXIST", { field, path: path.basename(targetAbs) });
      }
    }
  }
  throw invalid("无法确定不重名的目标路径", "EEXIST", { field, path: path.basename(targetAbs) });
}

// ---------------------------------------------------------------------------
// 条目元数据 / 列表
// ---------------------------------------------------------------------------

/** opendir 流式计数（O(1) 内存），口径与列表可见性一致（隐藏项按 showHidden 过滤），达到截断上限提前终止。
 *  注意：for-await 提前 return 时异步迭代器会自动关闭句柄，不能再手动 close（二次关闭抛错） */
async function countVisibleChildren(dirAbs, showHidden) {
  const dir = await fs.promises.opendir(dirAbs);
  let count = 0;
  for await (const entry of dir) {
    if (!showHidden && isHiddenEntry(entry.name)) {
      continue;
    }
    count += 1;
    if (count >= CHILD_COUNT_LIMIT) {
      return CHILD_COUNT_LIMIT;
    }
  }
  return count;
}

/**
 * 读取单条目元数据。
 * - lstat 判定软链；软链跟随目标取 isDir/size/mtime（与 fs 浏览一致：指向目录的链接按目录展示、可进入），
 *   目标不可达（悬空）→ isDir=false、size/mtime=null
 * - 目录 size=null；childCount 按列表可见性口径计数，越出根的目录链接不计数（不泄露目录外信息）
 * @param {string} rootDir 管理根目录
 * @param {string} absPath 条目绝对路径
 * @param {string} relPath 相对根的正斜杠路径
 * @param {string} name 条目名
 * @param {{showHidden?: boolean, withChildCount?: boolean}} [opts] withChildCount=false 时不做子项计数（搜索结果不需要）
 */
async function statEntry(rootDir, absPath, relPath, name, { showHidden = false, withChildCount = true } = {}) {
  const lst = await fs.promises.lstat(absPath);
  const isSymlink = lst.isSymbolicLink();
  let isDir = lst.isDirectory();
  let size = lst.isFile() ? lst.size : null;
  let mtimeMs = lst.mtimeMs;
  if (isSymlink) {
    try {
      const target = await fs.promises.stat(absPath);
      isDir = target.isDirectory();
      size = target.isFile() ? target.size : null;
      mtimeMs = target.mtimeMs;
    } catch {
      // 悬空链接：按文件展示，size/mtime 置空
      size = null;
      mtimeMs = null;
    }
  }
  let childCount = null;
  // 受保护目录不透明：列表可见（showHidden）但不暴露内部条目数（如 .tmp 下在途上传数量）
  if (isDir && withChildCount && !isProtectedEntry(name) && !(await escapesRoot(rootDir, absPath))) {
    try {
      childCount = await countVisibleChildren(absPath, showHidden);
    } catch (error) {
      log(LOG_ID, "WARN", "Count directory entries failed, childCount set to null", {
        path: relPath,
        error: error.message,
      });
    }
  }
  return {
    name,
    path: relPath,
    isDir,
    isSymlink,
    size: isDir ? null : size,
    mtimeMs,
    extension: isDir ? null : extensionOf(name),
    mimeType: isDir ? null : contentTypeFor(name),
    childCount,
    isHidden: isHiddenEntry(name),
    isProtected: isProtectedEntry(name),
  };
}

/** 根目录自身的元数据（path 为空串，不参与排序/删除） */
async function rootEntry(rootDir) {
  return {
    name: "",
    path: "",
    isDir: true,
    isSymlink: false,
    size: null,
    mtimeMs: (await fs.promises.stat(rootDir)).mtimeMs,
    extension: null,
    mimeType: null,
    childCount: null,
    isHidden: false,
    isProtected: true,
  };
}

/**
 * 列出目录一层子项（云电脑管理主列表），一次返回完整元数据（名称/大小/修改时间/类型/子项数）。
 * 文件管理器单层目录通常几十到几千项，readdir + 限量并发 lstat 即可，不像 computer 域拆成 list + meta 两步。
 * - 可见性：隐藏项（. 开头）默认不返回，showHidden 时返回并带 isHidden 供前端置灰
 * - counts 按目录内全部可见条目统计（不受 type / limit 影响），供顶部 "全部 N / 文件夹 N / 文件 N" 与
 *   "N 项 · N 个文件夹" 使用；目录链接按目标类型计入
 * - type 过滤后按 limit 截断，truncated=true；counts 仍为全量
 * - 根目录 / 目标目录不存在时返回空列表（exists=false），与 computer 域口径一致
 * @param {unknown} relPath 相对路径（空为根）
 * @param {{type?: unknown, showHidden?: boolean, limit?: unknown}} [opts]
 */
export async function listSandboxDir(relPath, { type, showHidden = false, limit } = {}) {
  const startedAt = Date.now();
  const rootDir = sandboxRoot();
  const typeFilter = normalizeType(type);
  const parsedLimit = limit == null || limit === "" ? NaN : parseDecimalInt(limit);
  const maxEntries =
    Number.isInteger(parsedLimit) && parsedLimit > 0
      ? Math.min(parsedLimit, config.SANDBOX_FILE_LIST_MAX_ENTRIES)
      : config.SANDBOX_FILE_LIST_MAX_ENTRIES;
  const relDir = displayRel(relPath);
  const listDir = resolveSandboxPath(rootDir, relPath);

  const empty = {
    path: relDir,
    entries: [],
    counts: { total: 0, dirs: 0, files: 0 },
    truncated: false,
    returned: 0,
    limit: maxEntries,
    exists: false,
  };
  // 根不存在：无从界定边界（escapesRoot 对缺失的根按越界返回），按空目录处理
  if (!fs.existsSync(rootDir)) {
    return empty;
  }
  assertNoProtectedSegments(rootDir, listDir, "path", relDir);
  await assertWithinRootReal(rootDir, listDir, "path", relDir);
  if (!fs.existsSync(listDir)) {
    return empty;
  }
  if (!(await fs.promises.stat(listDir)).isDirectory()) {
    throw invalid("path 必须是目录", "ENOTDIR", { field: "path", path: relDir });
  }

  const dirents = await fs.promises.readdir(listDir, { withFileTypes: true });
  // 可见性过滤；目录链接的类型需 stat 目标才能参与排序与计数（链接条目很少，单独探测不影响大开销）
  const visible = [];
  for (const dirent of dirents) {
    if (!showHidden && isHiddenEntry(dirent.name)) {
      continue;
    }
    let isDir = dirent.isDirectory();
    if (dirent.isSymbolicLink()) {
      const entryAbs = path.join(listDir, dirent.name);
      // 越出根的链接对文件管理不可达（stat / download / content 一律 ILLEGAL_PATH），展示它只会跟随泄露目标的
      // size/mtime 并产生打不开的条目——与 computer 域 isHiddenSymlink 同口径隐藏；悬空链接保留（用户可见可删，不泄露内容）
      if (await escapesRoot(rootDir, entryAbs)) {
        continue;
      }
      try {
        isDir = (await fs.promises.stat(entryAbs)).isDirectory();
      } catch {
        // 悬空链接：按文件展示
      }
    }
    visible.push({ dirent, isDir });
  }
  visible.sort((a, b) => compareEntries({ isDir: a.isDir, name: a.dirent.name }, { isDir: b.isDir, name: b.dirent.name }));

  const counts = { total: visible.length, dirs: 0, files: 0 };
  for (const item of visible) {
    if (item.isDir) {
      counts.dirs += 1;
    } else {
      counts.files += 1;
    }
  }

  const selected = visible.filter((item) => typeFilter === "all" || (typeFilter === "dir") === item.isDir);
  const page = selected.slice(0, maxEntries);
  // readdir 之后条目可能被并发删除（沙箱内 agent 常在写文件）：消失的条目跳过，不拖垮整个列表
  const statResults = await mapPool(page, STAT_CONCURRENCY, async (item) => {
    try {
      return await statEntry(rootDir, path.join(listDir, item.dirent.name), joinRel(relDir, item.dirent.name), item.dirent.name, {
        showHidden,
      });
    } catch (error) {
      if (!isVanishedEntryError(error)) {
        throw error;
      }
      log(LOG_ID, "DEBUG", "Entry vanished while listing, skipped", { path: joinRel(relDir, item.dirent.name), error: error.code });
      return null;
    }
  });
  const entries = statResults.filter(Boolean);

  log(LOG_ID, "DEBUG", "Listed sandbox directory", {
    path: relDir,
    total: counts.total,
    returned: entries.length,
    elapsedMs: Date.now() - startedAt,
  });

  return {
    path: relDir,
    entries,
    counts,
    truncated: selected.length > maxEntries,
    returned: entries.length,
    limit: maxEntries,
    exists: true,
  };
}

/** 单条目元数据（上传后回显 / 局部刷新）；根目录自身也可查询 */
export async function statSandboxEntry(relPath, { showHidden = false } = {}) {
  const rootDir = sandboxRoot();
  const abs = resolveSandboxPath(rootDir, relPath);
  const rel = toRelativePath(rootDir, abs);
  if (abs === path.resolve(rootDir)) {
    await lstatExisting(abs, "", "path");
    return rootEntry(rootDir);
  }
  assertNoProtectedSegments(rootDir, abs, "path", rel);
  await assertWithinRootReal(rootDir, abs, "path", rel);
  await lstatExisting(abs, rel);
  return statEntry(rootDir, abs, rel, path.basename(abs), { showHidden });
}

// ---------------------------------------------------------------------------
// 新建 / 重命名
// ---------------------------------------------------------------------------

/**
 * 在 parentPath 下新建一层目录（非递归：父目录须已存在）。
 * 名称经 validateEntryName（拒绝分隔符、相对段、NUL、超长）；受保护名禁止创建（否则创建即永久不可删）。
 * @param {unknown} parentRel 父目录相对路径（空为根）
 * @param {unknown} name 新目录名
 */
export async function createSandboxDirectory(parentRel, name) {
  const rootDir = sandboxRoot();
  const parentAbs = resolveSandboxPath(rootDir, parentRel, "parentPath");
  const parentRelNorm = toRelativePath(rootDir, parentAbs);
  await assertExistingDir(rootDir, parentAbs, "parentPath", parentRelNorm);
  assertNoProtectedSegments(rootDir, parentAbs, "parentPath", parentRelNorm);
  const safeName = safeEntryName(name, "name");
  if (isProtectedEntry(safeName)) {
    throw invalid(`受保护条目名，禁止创建: ${safeName}`, "PROTECTED", { field: "name", entry: safeName });
  }
  const target = path.join(parentAbs, safeName);
  try {
    await fs.promises.mkdir(target);
  } catch (error) {
    if (error.code === "EEXIST") {
      throw invalid(`同名条目已存在: ${safeName}`, "EEXIST", { field: "name", entry: safeName });
    }
    if (error.code === "ENOENT") {
      throw invalid("目录不存在", "ENOENT", { field: "parentPath", path: parentRelNorm });
    }
    log(LOG_ID, "WARN", "Create directory failed", { path: joinRel(parentRelNorm, safeName), error: error.message });
    throw invalid(`创建目录失败 (${error.code || error.message})`, "IO_ERROR", { field: "name", entry: safeName });
  }
  log(LOG_ID, "INFO", "Created directory", { path: joinRel(parentRelNorm, safeName) });
  return statEntry(rootDir, target, joinRel(parentRelNorm, safeName), safeName);
}

/**
 * 新建空文本文件（wx 独占创建：已存在即 EEXIST，不经冲突策略——由前端决定是否覆盖写入）。
 * @param {unknown} parentRel 父目录相对路径（空为根）
 * @param {unknown} name 文件名
 */
export async function createSandboxFile(parentRel, name) {
  const rootDir = sandboxRoot();
  const parentAbs = resolveSandboxPath(rootDir, parentRel, "parentPath");
  const parentRelNorm = toRelativePath(rootDir, parentAbs);
  await assertExistingDir(rootDir, parentAbs, "parentPath", parentRelNorm);
  assertNoProtectedSegments(rootDir, parentAbs, "parentPath", parentRelNorm);
  const safeName = safeEntryName(name, "name");
  if (isProtectedEntry(safeName)) {
    throw invalid(`受保护条目名，禁止创建: ${safeName}`, "PROTECTED", { field: "name", entry: safeName });
  }
  const target = path.join(parentAbs, safeName);
  try {
    await fs.promises.writeFile(target, "", { flag: "wx" });
  } catch (error) {
    if (error.code === "EEXIST") {
      throw invalid(`同名条目已存在: ${safeName}`, "EEXIST", { field: "name", entry: safeName });
    }
    log(LOG_ID, "WARN", "Create file failed", { path: joinRel(parentRelNorm, safeName), error: error.message });
    throw invalid(`创建文件失败 (${error.code || error.message})`, "IO_ERROR", { field: "name", entry: safeName });
  }
  log(LOG_ID, "INFO", "Created file", { path: joinRel(parentRelNorm, safeName) });
  return statEntry(rootDir, target, joinRel(parentRelNorm, safeName), safeName);
}

/**
 * 同目录重命名（文件 / 目录通用，newName 仅名字，跨目录移动走 move）。
 * 大小写不敏感文件系统（macOS/Windows）上仅改大小写的重命名会被判为重名而拒绝，属可接受的取舍。
 * @param {unknown} relPath 现有条目相对路径
 * @param {unknown} newName 新名字
 */
export async function renameSandboxEntry(relPath, newName) {
  const rootDir = sandboxRoot();
  const { abs, rel } = await resolveMutablePath(rootDir, relPath, { leafSymlinkOk: true });
  await lstatExisting(abs, rel);
  const safeName = safeEntryName(newName, "newName");
  if (isProtectedEntry(safeName)) {
    throw invalid(`受保护条目名，禁止使用: ${safeName}`, "PROTECTED", { field: "newName", entry: safeName });
  }
  const target = path.join(path.dirname(abs), safeName);
  if (await pathExists(target)) {
    throw invalid(`同名条目已存在: ${safeName}`, "EEXIST", { field: "newName", entry: safeName });
  }
  const targetRel = joinRel(toRelativePath(rootDir, path.dirname(abs)), safeName);
  try {
    await fs.promises.rename(abs, target);
  } catch (error) {
    log(LOG_ID, "WARN", "Rename failed", { path: rel, error: error.message });
    throw invalid(`重命名失败 (${error.code || error.message})`, "IO_ERROR", { field: "path", path: rel });
  }
  log(LOG_ID, "INFO", "Renamed entry", { from: rel, to: targetRel });
  return statEntry(rootDir, target, targetRel, safeName);
}

// ---------------------------------------------------------------------------
// 移动 / 复制 / 删除（批量，逐项结果）
// ---------------------------------------------------------------------------

/**
 * 移动或复制条目到 destDir（逐项结果，单项失败不影响其他项）。
 * - 源：根内、存在、非根、无受保护段
 * - 目标目录：须已存在；目标目录在源目录自身或其子树内时拒绝（移入自身子树 / 复制进自身会无限递归）
 * - 目标与源相同路径时拒绝（overwrite 策略会先删目标，等于删掉源）
 * - 同名冲突按策略处理（reject / overwrite / rename）
 * - move：源为普通文件且 reject / rename 时独占落盘（link + 删源，并发同名不互相覆盖）；其余同文件系统 rename，跨设备回退 cp + rm；
 *   copy 用 fs.cp（不跟随符号链接，按链接本身复制，目标已存在即失败）
 * @param {"move"|"copy"} mode
 * @param {unknown[]} relPaths 源条目相对路径数组
 * @param {unknown} destRel 目标目录相对路径
 * @param {{conflictPolicy?: unknown}} [opts]
 * @returns {Promise<{results: Array, succeeded: number, failed: number}>}
 */
async function transferEntries(mode, relPaths, destRel, { conflictPolicy } = {}) {
  const rootDir = sandboxRoot();
  assertBatchPaths(relPaths);
  const policy = normalizeConflictPolicy(conflictPolicy);
  const destAbs = resolveSandboxPath(rootDir, destRel, "destDir");
  const destRelNorm = toRelativePath(rootDir, destAbs);
  await assertExistingDir(rootDir, destAbs, "destDir", destRelNorm);
  assertNoProtectedSegments(rootDir, destAbs, "destDir", destRelNorm);

  const results = [];
  // 顺序执行：并发搬多个大目录会把磁盘 IO 打满，拖慢整机其他请求
  for (const item of relPaths) {
    const itemRel = displayRel(item);
    try {
      const { abs: srcAbs, rel } = await resolveMutablePath(rootDir, item, { leafSymlinkOk: true });
      const srcStat = await lstatExisting(srcAbs, rel);
      const srcIsDir = srcStat.isDirectory();
      if (srcIsDir && (destAbs === srcAbs || destAbs.startsWith(srcAbs + path.sep))) {
        throw invalid(`不能把目录移动/复制到自身或其子目录: ${rel}`, "CYCLE", { field: "paths", path: rel });
      }
      let target = path.join(destAbs, path.basename(srcAbs));
      if (target === srcAbs) {
        throw invalid(`源与目标相同: ${rel}`, "CYCLE", { field: "paths", path: rel });
      }
      assertNoProtectedSegments(rootDir, target, "destDir", destRelNorm);
      await assertWritableTarget(rootDir, target, "destDir", destRelNorm);
      let final;
      if (mode === "move" && !srcIsDir && !srcStat.isSymbolicLink() && policy !== "overwrite") {
        // 移动文件 + reject/rename：独占落盘（link + 删源），并发移动同名文件不会互相覆盖；
        // 源是符号链接时走 rename——link(2) 对符号链接源是否跟随因平台而异（macOS 跟随、Linux 不跟随），会改变"移动的是链接本体"的语义
        final = await placeExclusively(srcAbs, target, policy, { field: "destDir" });
      } else {
        final = await resolveConflictTarget(target, policy, { isDir: srcIsDir, field: "destDir" });
        await fs.promises.mkdir(path.dirname(final.abs), { recursive: true });
        if (mode === "move") {
          // 目录移动 / overwrite 走 rename：目录不能硬链接，rename 在 POSIX 会静默覆盖已存在的同名目标
          //（reject / rename 已做存在性预检，仅余并发写者的极窄窗口；overwrite 本就是覆盖语义）
          try {
            await fs.promises.rename(srcAbs, final.abs);
          } catch (error) {
            if (error.code !== "EXDEV") {
              throw error;
            }
            await fs.promises.cp(srcAbs, final.abs, { recursive: true, force: false, errorOnExist: true });
            await fs.promises.rm(srcAbs, { recursive: true, force: true });
          }
        } else {
          // copy：cp 带 errorOnExist，目标已存在即失败（并发写者抢先时报错而不是覆盖）
          await fs.promises.cp(srcAbs, final.abs, { recursive: true, force: false, errorOnExist: true });
        }
      }
      const finalRel = toRelativePath(rootDir, final.abs);
      log(LOG_ID, "INFO", mode === "move" ? "Moved entry" : "Copied entry", {
        from: rel,
        to: finalRel,
        overwritten: final.overwritten,
        renamed: final.renamed,
      });
      results.push({
        path: rel,
        success: true,
        targetPath: finalRel,
        overwritten: final.overwritten,
        renamed: final.renamed,
      });
    } catch (error) {
      const message = error instanceof ValidationError ? error.message : `${mode === "move" ? "移动" : "复制"}失败 (${error.code || error.message})`;
      if (!(error instanceof ValidationError)) {
        log(LOG_ID, "WARN", "Transfer entry failed", { mode, path: itemRel, error: error.message });
      }
      results.push({ path: itemRel, success: false, code: error.details?.code || "IO_ERROR", error: message });
    }
  }
  const succeeded = results.filter((r) => r.success).length;
  return { results, succeeded, failed: results.length - succeeded };
}

/** 移动条目到目标目录（文件 / 目录通用） */
export function moveSandboxEntries(relPaths, destRel, opts) {
  return transferEntries("move", relPaths, destRel, opts);
}

/** 复制条目到目标目录（文件 / 目录通用） */
export function copySandboxEntries(relPaths, destRel, opts) {
  return transferEntries("copy", relPaths, destRel, opts);
}

/**
 * 批量删除（直接删除，不进回收站：沙箱容器与个人电脑统一口径），逐项结果。
 * 根目录、受保护条目拒绝；符号链接只删链接本体（fs.rm 基于 lstat，不跟随）。
 * @param {unknown[]} relPaths
 * @returns {Promise<{results: Array, succeeded: number, failed: number}>}
 */
export async function deleteSandboxEntries(relPaths) {
  const rootDir = sandboxRoot();
  assertBatchPaths(relPaths);
  const results = [];
  for (const item of relPaths) {
    const itemRel = displayRel(item);
    try {
      const { abs, rel } = await resolveMutablePath(rootDir, item, { leafSymlinkOk: true });
      await lstatExisting(abs, rel);
      // force:false：条目在 lstat 之后被并发删除时按失败上报，不静默算成功
      await fs.promises.rm(abs, { recursive: true, force: false });
      log(LOG_ID, "INFO", "Deleted entry", { path: rel });
      results.push({ path: rel, success: true });
    } catch (error) {
      const message = error instanceof ValidationError ? error.message : `删除失败 (${error.code || error.message})`;
      if (!(error instanceof ValidationError)) {
        log(LOG_ID, "WARN", "Delete entry failed", { path: itemRel, error: error.message });
      }
      results.push({ path: itemRel, success: false, code: error.details?.code || "IO_ERROR", error: message });
    }
  }
  const succeeded = results.filter((r) => r.success).length;
  return { results, succeeded, failed: results.length - succeeded };
}

// ---------------------------------------------------------------------------
// 上传
// ---------------------------------------------------------------------------

/**
 * 修正 multipart 文件名编码。浏览器按原始 UTF-8 字节发送 filename，而 multer 未向 busboy 透传
 * defParamCharset，busboy 的 nullDecoder 把字节按 latin1 逐个透传，中文名会变成 "ç¯å¢…" 乱码落盘。
 * 标准修法：latin1 回转字节再按 UTF-8 解码。两条护栏保证不会二次解码 / 误解码：
 * - nullDecoder 的产物每个码点 ≤ 0xFF；出现更大码点说明已是正确解码（如网关按 RFC 5987 传 filename*），原样返回
 * - 回转后出现 U+FFFD 说明原字节不是合法 UTF-8（如真正的 latin1 名），原样返回
 * 表单字段值（path / relativePaths）走 defCharset=utf8，不受此问题影响。
 */
function decodeMultipartFilename(name) {
  const raw = String(name ?? "");
  if (!raw) {
    return raw;
  }
  for (let i = 0; i < raw.length; i += 1) {
    if (raw.charCodeAt(i) > 0xff) {
      return raw;
    }
  }
  const redecoded = Buffer.from(raw, "latin1").toString("utf8");
  if (!redecoded || redecoded.includes("\uFFFD")) {
    return raw;
  }
  return redecoded;
}

/**
 * 把 multer 暂存文件落盘到 destDir（逐文件结果）。
 * - 暂存文件由路由层 multer diskStorage 写到 {root}/.tmp/uploads，这里零拷贝落到目标位置（reject / rename 走 link + 删暂存，
 *   overwrite 走 movePath 的 rename / 跨设备 copy 回退）。不读进内存——云电脑文件可达 GB 级
 * - 落盘相对路径：relativePaths[i] 相对目标目录 destRel 解析（文件夹上传时前端按 webkitDirectory 传 "文件夹/子目录/文件"；
 *   不传目标目录即相对管理根目录——两种写法二选一，混用会多出一层目录），以其叶名为权威文件名；
 *   缺省取 originalname 的 basename（经网关转发时 filename 可能被改成 ASCII 回退，网关应始终下发 relativePaths）
 * - 文件名经 validateEntryName（拒绝分隔符 / 相对段 / 反斜杠）；relativePaths 整体经 resolveSandboxPath + 写入祖先边界检查
 * - 同名冲突按策略处理（请求未传取配置 SANDBOX_FILE_CONFLICT_POLICY）
 * - 单文件失败不影响其他文件；暂存文件由 router 级 cleanupMulterFiles 在响应关闭后统一清理
 *   （已 rename 走的暂存路径 unlink 报 ENOENT 被静默忽略）
 * - relativePaths 一旦提供须与 files 数量一致（整体拒绝，防止按下标错位落盘）；overwrite 策略只允许文件覆盖文件
 * @param {Array<{path: string, originalname: string, size: number, mimetype: string}>} files multer 文件对象
 * @param {unknown} destRel 目标目录相对路径（空为根）
 * @param {{relativePaths?: unknown, conflictPolicy?: unknown}} [opts]
 * @returns {Promise<{results: Array, succeeded: number, failed: number}>}
 */
export async function storeUploadedFiles(files, destRel, { relativePaths, conflictPolicy } = {}) {
  const rootDir = sandboxRoot();
  if (!Array.isArray(files) || files.length === 0) {
    throw invalid("files 不能为空", "INVALID_PARAM", { field: "files" });
  }
  const policy = normalizeConflictPolicy(conflictPolicy);
  const destAbs = resolveSandboxPath(rootDir, destRel, "path");
  const destRelNorm = toRelativePath(rootDir, destAbs);
  await assertExistingDir(rootDir, destAbs, "path", destRelNorm);
  assertNoProtectedSegments(rootDir, destAbs, "path", destRelNorm);
  const relList = Array.isArray(relativePaths) ? relativePaths : [];
  // relativePaths 与 files 按下标配对：数量不一致说明客户端传错，或 multer 丢弃了空 filename 的 part
  //（busboy 把空 filename 当普通字段）——按错位的下标落盘会把 B 存成 A 的名字，必须整体拒绝而不是静默错位
  if (relList.length > 0 && relList.length !== files.length) {
    throw invalid("relativePaths 与 files 数量不一致", "INVALID_PARAM", {
      field: "relativePaths",
      relativePathsCount: relList.length,
      filesCount: files.length,
    });
  }

  const results = [];
  for (let i = 0; i < files.length; i += 1) {
    const file = files[i];
    const originalName = decodeMultipartFilename(file?.originalname) || "file";
    let name = originalName;
    try {
      let target;
      // relativePaths[i]（文件夹上传 / 经网关转发）是 UTF-8 文本字段，以其叶名为权威文件名：
      // multipart 的 filename 经 Java 网关（Spring 对非 ASCII 名生成 ASCII 回退）或老客户端可能失真
      const declared = typeof relList[i] === "string" && relList[i].trim() ? relList[i] : "";
      if (declared) {
        target = resolveSandboxPath(destAbs, declared, "relativePaths");
        // "." / "./" / "x/.." 会解析到目标目录本身：overwrite 策略下等于删掉整个目标目录再顶替，必须拒绝
        if (target === destAbs) {
          throw invalid("relativePaths 不能指向目标目录本身", "INVALID_PARAM", {
            field: "relativePaths",
            index: i,
            relativePath: relList[i],
          });
        }
        name = safeEntryName(path.basename(target), "relativePaths");
      } else {
        // 未传相对路径：只取 originalname 的 basename（客户端可能带本地路径），再按单段名校验
        name = safeEntryName(path.basename(originalName), "files");
        target = resolveSandboxPath(destAbs, name, "files");
      }
      assertNoProtectedSegments(rootDir, target, "path", destRelNorm);
      await assertWritableTarget(rootDir, target, "path", destRelNorm);
      // 暂存路径缺失时 movePath 会静默返回（existsSync 不存在即 return），这里显式拒绝，避免"成功"但没落盘
      if (!file?.path) {
        throw invalid("上传暂存文件缺失", "IO_ERROR", { field: "files", index: i });
      }
      await fs.promises.mkdir(path.dirname(target), { recursive: true });
      let final;
      if (policy === "overwrite") {
        final = await resolveConflictTarget(target, policy, { isDir: false, field: "path" });
        await movePath(file.path, final.abs); // 覆盖语义：并发写同一目标后写者胜，双方都意图覆盖
      } else {
        // reject / rename：目标必须不存在，独占落盘（link + 删暂存），并发上传同名文件不会静默互相覆盖
        final = await placeExclusively(file.path, target, policy, { field: "path" });
      }
      const finalRel = toRelativePath(rootDir, final.abs);
      log(LOG_ID, "INFO", "Stored uploaded file", {
        path: finalRel,
        size: file.size,
        overwritten: final.overwritten,
        renamed: final.renamed,
      });
      results.push({
        name: path.basename(final.abs),
        path: finalRel,
        size: file.size,
        success: true,
        overwritten: final.overwritten,
        renamed: final.renamed,
      });
    } catch (error) {
      const message = error instanceof ValidationError ? error.message : `上传失败 (${error.code || error.message})`;
      log(LOG_ID, "WARN", "Store uploaded file failed", { name, error: error.message });
      results.push({ name, path: null, size: file?.size ?? 0, success: false, code: error.details?.code || "IO_ERROR", error: message });
    }
  }
  const succeeded = results.filter((r) => r.success).length;
  return { results, succeeded, failed: results.length - succeeded };
}

// ---------------------------------------------------------------------------
// 文本内容读写
// ---------------------------------------------------------------------------

/**
 * 读取文本文件内容（在线预览 / 编辑器加载）。
 * 非文件、超过 SANDBOX_FILE_CONTENT_MAX_BYTES、二进制文件（isbinaryfile 读文件头判定）均拒绝。
 * @param {unknown} relPath
 * @returns {Promise<{path: string, content: string, size: number, mtimeMs: number, encoding: "utf8"}>}
 */
export async function readSandboxContent(relPath) {
  const rootDir = sandboxRoot();
  const abs = resolveSandboxPath(rootDir, relPath);
  const rel = toRelativePath(rootDir, abs);
  assertNoProtectedSegments(rootDir, abs, "path", rel);
  await assertWithinRootReal(rootDir, abs, "path", rel);
  await lstatExisting(abs, rel);
  // 跟随（界内）符号链接读取目标：与静态文件 sendFile 口径一致，只要最终是文件即可
  let stat;
  try {
    stat = await fs.promises.stat(abs);
  } catch (error) {
    if (error.code === "ENOENT") {
      throw invalid("条目不存在（悬空符号链接）", "ENOENT", { field: "path", path: rel });
    }
    throw error;
  }
  if (!stat.isFile()) {
    throw invalid("path 必须是文件", "EISDIR", { field: "path", path: rel });
  }
  const maxBytes = config.SANDBOX_FILE_CONTENT_MAX_BYTES;
  if (stat.size > maxBytes) {
    throw invalid(`文件过大，不支持在线预览 (>${Math.round(maxBytes / 1024 / 1024)}MB)`, "TOO_LARGE", {
      field: "path",
      path: rel,
      size: stat.size,
      maxSize: maxBytes,
    });
  }
  if (await isBinaryFile(abs)) {
    throw invalid("二进制文件，不支持在线预览", "BINARY_FILE", { field: "path", path: rel });
  }
  let content;
  try {
    content = await fs.promises.readFile(abs, "utf8");
  } catch (error) {
    log(LOG_ID, "WARN", "Read file content failed", { path: rel, error: error.message });
    throw new SystemError(`读取文件失败: ${error.message}`, { path: rel, originalError: error.message });
  }
  return { path: rel, content, size: stat.size, mtimeMs: stat.mtimeMs, encoding: "utf8" };
}

/**
 * 写入文本内容（编辑器保存）。目标已存在时必须是普通文件；不存在时创建（父目录须存在）。
 * 内容按 UTF-8 字节数受 SANDBOX_FILE_CONTENT_MAX_BYTES 约束，与预览上限对称。
 * @param {unknown} relPath
 * @param {unknown} content 文本内容（必须为字符串）
 */
export async function writeSandboxContent(relPath, content) {
  const rootDir = sandboxRoot();
  if (typeof content !== "string") {
    throw invalid("content 必须为字符串", "INVALID_PARAM", { field: "content", type: typeof content });
  }
  const bytes = Buffer.byteLength(content, "utf8");
  const maxBytes = config.SANDBOX_FILE_CONTENT_MAX_BYTES;
  if (bytes > maxBytes) {
    throw invalid(`内容过大，超过单文件文本上限 (>${Math.round(maxBytes / 1024 / 1024)}MB)`, "TOO_LARGE", {
      field: "content",
      size: bytes,
      maxSize: maxBytes,
    });
  }
  const { abs, rel } = await resolveMutablePath(rootDir, relPath);
  // 目标已存在：写内容会跟随链接，须按目标判定——叶子是符号链接时目标必须存在（悬空链接按未越界放行了 realpath 校验，
  // 若继续 writeFile 会在链接指向的任意位置创建文件）；悬空链接直接拒绝，不断言目标在根内（能解析的越界链接已被 realpath 校验拦下）
  let existing;
  try {
    existing = await fs.promises.lstat(abs);
  } catch (error) {
    if (error.code !== "ENOENT") {
      throw error;
    }
  }
  if (existing) {
    if (existing.isSymbolicLink()) {
      let target;
      try {
        target = await fs.promises.stat(abs);
      } catch (error) {
        if (error.code === "ENOENT") {
          throw invalid("目标是悬空符号链接，不能写入", "ENOENT", { field: "path", path: rel });
        }
        throw error;
      }
      if (!target.isFile()) {
        throw invalid("path 必须是文件", "EISDIR", { field: "path", path: rel });
      }
    } else if (!existing.isFile()) {
      throw invalid("path 必须是文件", "EISDIR", { field: "path", path: rel });
    }
  } else {
    await assertWritableTarget(rootDir, abs, "path", rel);
    try {
      await fs.promises.access(path.dirname(abs), fs.constants.W_OK);
    } catch (error) {
      throw invalid("父目录不存在或不可写", "ENOENT", { field: "path", path: rel });
    }
  }
  try {
    await fs.promises.writeFile(abs, content, "utf8");
  } catch (error) {
    log(LOG_ID, "WARN", "Write file content failed", { path: rel, error: error.message });
    throw new SystemError(`写入文件失败: ${error.message}`, { path: rel, originalError: error.message });
  }
  const stat = await fs.promises.stat(abs);
  log(LOG_ID, "INFO", "Wrote file content", { path: rel, size: bytes });
  return { path: rel, size: bytes, mtimeMs: stat.mtimeMs };
}

// ---------------------------------------------------------------------------
// 搜索
// ---------------------------------------------------------------------------

/**
 * 按名称搜索（大小写不敏感的子串匹配），从 path 起逐层广度优先。
 * 有界：最多访问 SEARCH_MAX_VISIT 个条目、返回 limit 条（缺省 200）、耗时 SEARCH_TIMEOUT_MS；任一触顶即 truncated=true。
 * 隐藏与受保护条目始终跳过（harness 目录内文件数以万计，既不该搜到也不该扫）；
 * 不下钻目录符号链接（界外链接不可进入，界内链接可能成环）。结果条目带完整元数据（不含 childCount）。
 * @param {unknown} relPath 起始目录相对路径（空为根）
 * @param {unknown} kw 关键词
 * @param {{type?: unknown, limit?: unknown, maxVisit?: unknown, timeoutMs?: unknown}} [opts]
 */
export async function searchSandboxFiles(relPath, kw, { type, limit, maxVisit, timeoutMs } = {}) {
  const startedAt = Date.now();
  const rootDir = sandboxRoot();
  const keyword = kw == null ? "" : String(kw).trim();
  if (!keyword) {
    throw invalid("kw 不能为空", "INVALID_PARAM", { field: "kw" });
  }
  if (keyword.length > 255) {
    throw invalid("kw 过长", "INVALID_PARAM", { field: "kw", length: keyword.length });
  }
  const typeFilter = normalizeType(type);
  const parsedLimit = limit == null || limit === "" ? NaN : parseDecimalInt(limit);
  const resultLimit = Number.isInteger(parsedLimit) && parsedLimit > 0 ? Math.min(parsedLimit, 1000) : SEARCH_DEFAULT_LIMIT;
  const parsedVisit = maxVisit == null || maxVisit === "" ? NaN : parseDecimalInt(maxVisit);
  const visitLimit = Number.isInteger(parsedVisit) && parsedVisit > 0 ? Math.min(parsedVisit, SEARCH_MAX_VISIT) : SEARCH_MAX_VISIT;
  const parsedTimeout = timeoutMs == null || timeoutMs === "" ? NaN : parseDecimalInt(timeoutMs);
  const timeout = Number.isInteger(parsedTimeout) && parsedTimeout > 0 ? Math.min(parsedTimeout, 15000) : SEARCH_TIMEOUT_MS;
  const deadline = startedAt + timeout;

  const relDir = displayRel(relPath);
  const startAbs = resolveSandboxPath(rootDir, relPath);
  assertNoProtectedSegments(rootDir, startAbs, "path", relDir);
  await assertExistingDir(rootDir, startAbs, "path", relDir);
  const kwLower = keyword.toLowerCase();

  const matched = [];
  let visited = 0;
  let truncated = false;
  // BFS 用下标推进而非 shift()：队列长度与目录数同阶，shift 的 O(n) 搬移在大树上退化为 O(n²)
  const queue = [{ abs: startAbs, rel: relDir }];
  let head = 0;
  outer: while (head < queue.length) {
    const { abs: dirAbs, rel: dirRel } = queue[head];
    head += 1;
    let dirents;
    try {
      dirents = await fs.promises.readdir(dirAbs, { withFileTypes: true });
    } catch {
      // 单个子目录不可读 / 扫描中被删除：跳过其子树，不拖垮整个请求
      continue;
    }
    for (const dirent of dirents) {
      if (visited >= visitLimit || matched.length >= resultLimit || Date.now() > deadline) {
        truncated = true;
        break outer;
      }
      visited += 1;
      if (isHiddenEntry(dirent.name) || isProtectedEntry(dirent.name)) {
        continue;
      }
      const entryAbs = path.join(dirAbs, dirent.name);
      const entryRel = joinRel(dirRel, dirent.name);
      const isSymlink = dirent.isSymbolicLink();
      let isDir = dirent.isDirectory();
      if (isSymlink) {
        if (await escapesRoot(rootDir, entryAbs)) {
          continue;
        }
        try {
          isDir = (await fs.promises.stat(entryAbs)).isDirectory();
        } catch {
          continue; // 悬空链接
        }
      }
      if (dirent.name.toLowerCase().includes(kwLower)) {
        if (typeFilter === "all" || (typeFilter === "dir") === isDir) {
          matched.push({ abs: entryAbs, rel: entryRel, name: dirent.name, isDir });
        }
      }
      if (isDir && !isSymlink) {
        queue.push({ abs: entryAbs, rel: entryRel });
      }
    }
  }

  //  只对命中的 ≤limit 条做 lstat/stat（搜索路径本身不查元数据，也不做子项计数）；
  //  readdir 顺序是文件系统序，按路径排序保证响应稳定；扫描期间被删除的命中条目跳过
  matched.sort((a, b) => SORT_COLLATOR.compare(a.rel, b.rel));
  const entries = (
    await mapPool(matched, STAT_CONCURRENCY, async (item) => {
      try {
        return await statEntry(rootDir, item.abs, item.rel, item.name, { withChildCount: false });
      } catch (error) {
        if (!isVanishedEntryError(error)) {
          throw error;
        }
        return null;
      }
    })
  ).filter(Boolean);

  log(LOG_ID, "INFO", "Searched sandbox files", {
    path: relDir,
    kw: keyword,
    matched: entries.length,
    visited,
    truncated,
    elapsedMs: Date.now() - startedAt,
  });

  return {
    path: relDir,
    kw: keyword,
    entries,
    truncated,
    visited,
    elapsedMs: Date.now() - startedAt,
  };
}

// ---------------------------------------------------------------------------
// 打包下载
// ---------------------------------------------------------------------------

/**
 * 单条目下载目标解析（文件走 sendFile 流式 + Range，目录走 zip）：根内、realpath 级未越界、存在。
 * 根目录自身不可下载（整体打包请显式选目录/多选）；FIFO / 设备文件等特殊类型拒绝。
 * @param {unknown} relPath
 * @returns {Promise<{absPath: string, rel: string, name: string, isDir: boolean, size: number|null, mtimeMs: number}>}
 */
export async function resolveSandboxDownload(relPath) {
  const rootDir = sandboxRoot();
  const abs = resolveSandboxPath(rootDir, relPath);
  const rel = toRelativePath(rootDir, abs);
  assertNoProtectedSegments(rootDir, abs, "path", rel);
  await assertWithinRootReal(rootDir, abs, "path", rel);
  if (abs === path.resolve(rootDir)) {
    throw invalid("不能下载管理根目录", "ROOT_FORBIDDEN", { field: "path", path: rel });
  }
  await lstatExisting(abs, rel);
  // 跟随（界内）符号链接：与静态文件 sendFile 口径一致
  const stat = await fs.promises.stat(abs);
  const base = { absPath: abs, rel, name: path.basename(abs), size: null, mtimeMs: stat.mtimeMs };
  if (stat.isFile()) {
    return { ...base, isDir: false, size: stat.size };
  }
  if (stat.isDirectory()) {
    return { ...base, isDir: true };
  }
  throw invalid("不支持下载该类型的条目", "UNSUPPORTED_TYPE", { field: "path", path: rel });
}

/**
 * zip 条目名消毒（生成侧 Zip Slip 防护，与解压侧 assertSafeZipEntryPath 同一规则）：
 * POSIX 合法文件名可含反斜杠（"..\..\evil.txt" 是单个文件），打进 zip 后被 Windows 端解压器当作路径分隔符
 * 就会写到目标目录之外；首个段形如盘符（"C:"）在解压侧也会被整体拒绝。按 / 分段：反斜杠 / 控制字符替换移除，
 * 空段 / "." / ".." 段替换为 "_"，盘符形态去冒号。只改条目名不改磁盘文件，导出不丢文件。
 */
function safeZipEntryName(name) {
  return String(name)
    .split("/")
    .map((segment, index) => {
      let cleaned = segment.replace(/[\\\x00-\x1f\x7f]/g, "_");
      if (index === 0 && /^[a-zA-Z]:/.test(cleaned)) {
        cleaned = cleaned.replace(":", "_");
      }
      return !cleaned || cleaned === "." || cleaned === ".." ? "_" : cleaned;
    })
    .join("/");
}

/** zip 文件名归一：去路径分隔符与控制字符、长度护栏、统一 .zip 后缀 */
function normalizeZipName(zipName, fallback) {
  let name = String(zipName == null ? "" : zipName).replace(/[\/\\]/g, "_").replace(/[\x00-\x1f\x7f]/g, "").trim();
  if (!name) {
    name = fallback;
  }
  if (name.length > 200) {
    name = name.slice(0, 200);
  }
  return /\.zip$/i.test(name) ? name : `${name}.zip`;
}

/**
 * 收集待打包条目（一次遍历同时完成体积统计与文件清单，避免 archiver 再走一遍；体积与条目数在遍历中即判，
 * 超限立刻中止——不会把一棵 500GB 的树扫完才拒绝）。
 * 跳过：受保护条目（harness 内部目录，内含数万文件且不属于用户数据）、目录内部的全部符号链接
 * （界外链接会泄露内容，界内目录链接可能成环）；顶层条目为链接时是用户显式选择，解析其目标
 * （界外链接已在 createSandboxZip 被 realpath 边界拒绝，目标须为常规文件或目录）。
 * 隐藏的非受保护条目（.git/.env/.gitignore 等）照常打包——下载是导出语义，静默丢 dotfile 会造成数据丢失。
 * 空目录记录为目录条目以保留结构。
 * @param {string[]} absPaths 顶层条目绝对路径
 * @param {string[]} topNames 各顶层条目在 zip 内的根名（调用方已处理重名）
 * @param {{maxBytes: number, maxEntries: number}} limits
 */
async function collectZipEntries(absPaths, topNames, { maxBytes, maxEntries }) {
  const files = [];
  const dirs = [];
  let totalBytes = 0;
  let skippedLinks = 0;

  function assertWithinLimits() {
    if (totalBytes > maxBytes) {
      throw invalid(`下载失败: 总大小 ${(totalBytes / 1024 / 1024 / 1024).toFixed(2)}GB 超过上限 ${(maxBytes / 1024 / 1024 / 1024).toFixed(2)}GB`, "TOO_LARGE", {
        field: "paths",
        totalBytes,
        maxSize: maxBytes,
      });
    }
    if (files.length + dirs.length > maxEntries) {
      throw invalid(`下载失败: 条目数 ${files.length + dirs.length} 超过上限 ${maxEntries}`, "TOO_LARGE", {
        field: "paths",
        entries: files.length + dirs.length,
        maxEntries,
      });
    }
  }

  async function walkFile(absPath, name, { follow = false } = {}) {
    // stat 而非 lstat：顶层条目可能是链接，按目标体积计
    const st = await fs.promises.stat(absPath);
    totalBytes += st.size;
    // follow：顶层链接须按目标内容打包——archive.file() 对链接会写成 zip 符号链接条目（内容是目标路径），
    // Windows 资源管理器解压不出有效文件；目录内部的链接已在 walkDir 跳过（防泄露 / 成环）
    files.push({ abs: absPath, name, follow, size: st.size, mtime: st.mtime });
    assertWithinLimits();
  }

  async function walkDir(dirAbs, zipDir) {
    const dirents = await fs.promises.readdir(dirAbs, { withFileTypes: true });
    const visible = dirents.filter((dirent) => !isProtectedEntry(dirent.name));
    if (visible.length === 0) {
      dirs.push(zipDir);
      assertWithinLimits();
      return;
    }
    for (const dirent of visible) {
      if (dirent.isSymbolicLink()) {
        skippedLinks += 1;
        continue;
      }
      const abs = path.join(dirAbs, dirent.name);
      const name = `${zipDir}/${safeZipEntryName(dirent.name)}`;
      if (dirent.isDirectory()) {
        await walkDir(abs, name);
      } else if (dirent.isFile()) {
        await walkFile(abs, name);
      }
    }
  }

  for (let i = 0; i < absPaths.length; i += 1) {
    const top = absPaths[i];
    const topName = topNames[i];
    const lst = await fs.promises.lstat(top);
    const type = lst.isSymbolicLink() ? await fs.promises.stat(top) : lst;
    if (type.isDirectory()) {
      await walkDir(top, topName);
    } else if (type.isFile()) {
      await walkFile(top, topName, { follow: lst.isSymbolicLink() });
    } else {
      throw invalid("不支持打包该类型的条目", "UNSUPPORTED_TYPE", { field: "paths", path: topNames[i] });
    }
  }
  return { files, dirs, totalBytes, skippedLinks };
}

/**
 * 创建 zip 归档流（目录下载 / 多选下载）。
 * 每个顶层条目在 zip 内以 basename 为根；多个顶层条目 basename 重名（如 a/x.txt 与 b/x.txt）时改用各自相对根的路径作根名，
 * 避免 zip 内重名互相覆盖。管理根目录自身不可打包（与单条目下载同口径），受保护条目不可作为顶层（PROTECTED）。
 * 体积超过 SANDBOX_FILE_DOWNLOAD_MAX_BYTES 或条目数超过 ZIP_MAX_ENTRIES 拒绝（遍历中即判）。
 * 压缩等级 6：云电脑文件多为音视频 / 图片，等级 9 只增 CPU 不减体积。
 * @param {unknown[]} relPaths 顶层条目相对路径数组
 * @param {{zipName?: unknown}} [opts]
 * @returns {Promise<{archive: import("archiver").Archiver, zipName: string, totalBytes: number, fileCount: number}>}
 */
export async function createSandboxZip(relPaths, { zipName } = {}) {
  const rootDir = sandboxRoot();
  assertBatchPaths(relPaths);
  const absPaths = [];
  const relList = [];
  for (const item of relPaths) {
    const abs = resolveSandboxPath(rootDir, item);
    const rel = toRelativePath(rootDir, abs);
    if (abs === path.resolve(rootDir)) {
      throw invalid("不能打包管理根目录", "ROOT_FORBIDDEN", { field: "paths", path: rel });
    }
    assertNoProtectedSegments(rootDir, abs, "paths", rel);
    await assertWithinRootReal(rootDir, abs, "paths", rel);
    await lstatExisting(abs, rel, "paths");
    absPaths.push(abs);
    relList.push(rel);
  }

  // 重名的顶层 basename 改用相对根路径作 zip 内根名（目录层级保留，解压后不会互相覆盖）
  const baseNames = absPaths.map((abs) => path.basename(abs) || "files");
  const duplicated = new Set(baseNames.filter((n, i) => baseNames.indexOf(n) !== i));
  const topNames = baseNames.map((n, i) => safeZipEntryName(duplicated.has(n) ? relList[i] : n));

  const { files, dirs, totalBytes, skippedLinks } = await collectZipEntries(absPaths, topNames, {
    maxBytes: config.SANDBOX_FILE_DOWNLOAD_MAX_BYTES,
    maxEntries: ZIP_MAX_ENTRIES,
  });

  // 单条目以条目名命名（目录名 / 文件名.zip）；多条目以首个条目名 + "等N项" 命名，便于前端展示
  const fallback =
    absPaths.length === 1
      ? `${path.basename(absPaths[0])}.zip`
      : `${path.basename(absPaths[0])}等${absPaths.length}项.zip`;
  const name = normalizeZipName(zipName, fallback);

  const archive = archiver("zip", { zlib: { level: 6 } });
  for (const dir of dirs) {
    archive.append(null, { name: `${dir}/`, type: "directory" });
  }
  for (const file of files) {
    if (file.follow) {
      // 顶层链接按目标内容打包：archive.file() 会按 lstat 把链接写成 zip 符号链接条目，
      // 这里改用流 + 显式 size/mtime（流在 append 时即打开，仅顶层链接走此路径，句柄数可控）
      archive.append(fs.createReadStream(file.abs), { name: file.name, size: file.size, date: file.mtime });
    } else {
      archive.file(file.abs, { name: file.name });
    }
  }

  log(LOG_ID, "INFO", "Created zip archive", {
    entries: relList,
    fileCount: files.length,
    totalBytes,
    skippedLinks,
    zipName: name,
  });
  return { archive, zipName: name, totalBytes, fileCount: files.length };
}

// ---------------------------------------------------------------------------
// 模块配置
// ---------------------------------------------------------------------------

/** 模块运行配置（供前端展示上限 / 冲突策略）。根目录只回 basename 作面包屑标签，不暴露绝对路径（个人机上可能是家目录） */
export function getSandboxFileConfig() {
  const root = toDisplayPath(sandboxRoot()).replace(/\/+$/, "");
  return {
    rootName: root.slice(root.lastIndexOf("/") + 1) || "/",
    maxUploadBytes: config.SANDBOX_FILE_UPLOAD_MAX_BYTES,
    maxUploadCount: config.SANDBOX_FILE_UPLOAD_MAX_COUNT,
    maxDownloadBytes: config.SANDBOX_FILE_DOWNLOAD_MAX_BYTES,
    maxContentBytes: config.SANDBOX_FILE_CONTENT_MAX_BYTES,
    conflictPolicy: config.SANDBOX_FILE_CONFLICT_POLICY,
    protectedEntries: [...(config.SANDBOX_FILE_PROTECTED_ENTRIES || [])],
    listMaxEntries: config.SANDBOX_FILE_LIST_MAX_ENTRIES,
  };
}
