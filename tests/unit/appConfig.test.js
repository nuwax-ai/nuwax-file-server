import path from "path";
import { spawnSync } from "child_process";
import { fileURLToPath, pathToFileURL } from "url";
import { validateConfig } from "../../src/appConfig/index.js";

const MODULE_PATH = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../src/appConfig/index.js");

/** 在独立进程里加载配置模块：启动校验在模块加载时执行，只有新进程才能重放。 */
function loadConfigInChildProcess(env) {
  // 用真实的导入路径加载模块，成功时打印读取到的两个值。
  const script = [
    `import(${JSON.stringify(pathToFileURL(MODULE_PATH).href)})`,
    ".then((m) => console.log(JSON.stringify({",
    "  owner: m.default.RCODER_AGENT_BOUND_USER_ID,",
    "  root: m.default.COMPUTER_WORKSPACE_DIR,",
    "})))",
    '.catch((e) => { console.error(`LOAD_FAILED: ${e.message}`); process.exit(3); })',
  ].join("");
  const envOverrides = Object.fromEntries(
    Object.entries(env).filter(([, value]) => value !== undefined)
  );
  const result = spawnSync(process.execPath, ["-e", script], {
    cwd: path.resolve(path.dirname(MODULE_PATH), "../.."),
    encoding: "utf8",
    env: { ...process.env, NODE_ENV: "test", LOG_CONSOLE_ENABLED: "false", ...envOverrides },
    timeout: 20000,
  });
  return {
    status: result.status,
    // 模块加载时 dotenv 和 env 文件的提示也走 stdout，结果在最后一行。
    stdout: result.stdout.trim().split("\n").pop(),
    stderr: result.stderr,
  };
}

describe("appConfig: RCODER_AGENT_BOUND_USER_ID", () => {
  describe("validateConfig", () => {
    test("passes when the volume owner is not declared", () => {
      expect(() => validateConfig({ RCODER_AGENT_BOUND_USER_ID: "", COMPUTER_WORKSPACE_DIR: undefined })).not.toThrow();
    });

    test("passes when the volume owner and the workspace root are both set", () => {
      expect(() =>
        validateConfig({ RCODER_AGENT_BOUND_USER_ID: "u_1", COMPUTER_WORKSPACE_DIR: "/home/user" })
      ).not.toThrow();
    });

    test("fails fast when the volume owner is declared without a workspace root", () => {
      expect(() =>
        validateConfig({ RCODER_AGENT_BOUND_USER_ID: "u_1", COMPUTER_WORKSPACE_DIR: "" })
      ).toThrow(
        "RCODER_AGENT_BOUND_USER_ID is set but COMPUTER_WORKSPACE_DIR is empty: the single-user volume view needs the workspace root"
      );
    });
  });

  describe("module load", () => {
    test("refuses to start when the volume owner is set but the workspace root is empty", () => {
      const result = loadConfigInChildProcess({
        RCODER_AGENT_BOUND_USER_ID: "u_1",
        COMPUTER_WORKSPACE_DIR: "",
      });

      expect(result.status).toBe(3);
      expect(result.stderr).toContain("Invalid configuration: RCODER_AGENT_BOUND_USER_ID is set");
    });

    test("reads the owner with surrounding whitespace trimmed", () => {
      const result = loadConfigInChildProcess({
        RCODER_AGENT_BOUND_USER_ID: "  u_1 \n",
        COMPUTER_WORKSPACE_DIR: "/home/user",
      });

      expect(result.status).toBe(0);
      expect(JSON.parse(result.stdout)).toEqual({ owner: "u_1", root: "/home/user" });    });

    test("leaves the owner empty when the variable is not set", () => {
      const result = loadConfigInChildProcess({ RCODER_AGENT_BOUND_USER_ID: undefined });

      expect(result.status).toBe(0);
      expect(JSON.parse(result.stdout).owner).toBe("");
    });
  });
});
