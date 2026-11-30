import fs from "fs";
import os from "os";
import path from "path";
import express from "express";
import { jest } from "@jest/globals";
import request from "supertest";
import config from "../../src/appConfig/index.js";
import { ValidationError } from "../../src/utils/error/errorHandler.js";
import { AGENT_ROOT_MAP } from "../../src/utils/common/AgentWorkspaceUtils.js";
import {
  getAgentStorePath,
  getProjectStoreRoot,
} from "../../src/utils/common/agentStoreUtils.js";
import { pushSkillsToWorkspace } from "../../src/utils/computer/computerUtils.js";
import {
  computerUserRoot,
  ensureWorkspaceDir,
  isSingleUserVolume,
  resolveLogDir,
  resolveWorkspaceDir,
} from "../../src/utils/computer/workspaceContext.js";
import computerRouter from "../../src/routes/computerRoutes.js";

/**
 * computer 域的工作区布局由 RCODER_AGENT_BOUND_USER_ID 决定（与 Rust 版 file-server 同一个判定）：
 * - 未设置：共享卷形态，{COMPUTER_WORKSPACE_DIR}/{userId}/{cId}；
 * - 非空：单用户卷形态，卷根就是该用户的家目录，{COMPUTER_WORKSPACE_DIR}/{cId}，并校验请求里的 userId。
 */
const ROOT = "/app/computer-project-workspace";
const TASK_AGENT = { workspaceType: "taskAgent", isUserApp: false, isNormalProject: false };
const NORMAL_PROJECT = {
  workspaceType: "normalProject",
  appId: "p_1",
  isUserApp: false,
  isNormalProject: true,
};

/** 切换卷形态：owner 为空即共享卷形态。 */
function useVolume(owner) {
  config.RCODER_AGENT_BOUND_USER_ID = owner;
}

/** pushSkillsToWorkspace 探测"工作区技能目录是否已是软链"时实际查看的路径。 */
function probedSkillsPath(lstatSpy) {
  const skillsDir = path.join(AGENT_ROOT_MAP.agents, "skills");
  const call = lstatSpy.mock.calls.map(([probed]) => String(probed)).find((probed) => probed.endsWith(skillsDir));
  if (!call) {
    throw new Error(`lstatSync was not called with a path ending in ${skillsDir}`);
  }
  // <工作区>/.agents/skills → <工作区>
  return path.dirname(path.dirname(call));
}

describe("computer workspace layout", () => {
  const original = { owner: config.RCODER_AGENT_BOUND_USER_ID, root: config.COMPUTER_WORKSPACE_DIR };
  let tmpRoot;

  beforeEach(() => {
    config.COMPUTER_WORKSPACE_DIR = ROOT;
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "computer-volume-layout-"));
  });

  afterEach(() => {
    useVolume(original.owner);
    config.COMPUTER_WORKSPACE_DIR = original.root;
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  });

  describe("shared volume (RCODER_AGENT_BOUND_USER_ID unset)", () => {
    beforeEach(() => {
      useVolume("");
    });

    test("detects the shared form", () => {
      expect(isSingleUserVolume()).toBe(false);
      expect(config.RCODER_AGENT_BOUND_USER_ID).toBe("");
    });

    test("keeps the user level for taskAgent and normalProject", () => {
      expect(resolveWorkspaceDir(TASK_AGENT, "u_1", "c_9")).toBe(path.join(ROOT, "u_1", "c_9"));
      expect(resolveWorkspaceDir(null, "u_1", "c_9")).toBe(path.join(ROOT, "u_1", "c_9"));
      expect(resolveWorkspaceDir(NORMAL_PROJECT, "u_1", "c_9")).toBe(
        path.join(ROOT, "u_1", "normalProject", "p_1")
      );
      expect(computerUserRoot("u_1")).toBe(path.join(ROOT, "u_1"));
    });

    test("accepts any user id", () => {
      expect(() => computerUserRoot("someone-else")).not.toThrow();
    });

    test("keeps the user level for the agent store", () => {
      expect(getAgentStorePath("u_1", 7)).toBe(path.join(ROOT, "u_1", ".agent-store", "7"));
      expect(getProjectStoreRoot("u_1", NORMAL_PROJECT)).toBe(
        path.join(ROOT, "u_1", ".agent-store", "np-p_1")
      );
    });

    test("creates the workspace under the user directory", async () => {
      config.COMPUTER_WORKSPACE_DIR = tmpRoot;

      const workspaceDir = await ensureWorkspaceDir(TASK_AGENT, "u_1", "c_9", "test");

      expect(workspaceDir).toBe(path.join(tmpRoot, "u_1", "c_9"));
      expect(fs.existsSync(workspaceDir)).toBe(true);
      expect(resolveLogDir(TASK_AGENT, "u_1", "c_9")).toBe(path.join(workspaceDir, ".logs"));
    });
  });

  describe("single-user volume (RCODER_AGENT_BOUND_USER_ID set)", () => {
    beforeEach(() => {
      useVolume("u_1");
    });

    test("detects the single-user form", () => {
      expect(isSingleUserVolume()).toBe(true);
    });

    test("drops the user level for taskAgent and normalProject", () => {
      expect(resolveWorkspaceDir(TASK_AGENT, "u_1", "c_9")).toBe(path.join(ROOT, "c_9"));
      expect(resolveWorkspaceDir(null, "u_1", "c_9")).toBe(path.join(ROOT, "c_9"));
      expect(resolveWorkspaceDir(NORMAL_PROJECT, "u_1", "c_9")).toBe(
        path.join(ROOT, "normalProject", "p_1")
      );
      expect(computerUserRoot("u_1")).toBe(ROOT);
    });

    test("rejects a user id that is not the volume owner", () => {
      let thrown;
      try {
        resolveWorkspaceDir(TASK_AGENT, "u_other", "c_9");
      } catch (error) {
        thrown = error;
      }

      // 与 Rust 版 file-server 同一文案，状态码 400。
      expect(thrown).toBeInstanceOf(ValidationError);
      expect(thrown.message).toBe("userId 'u_other' does not match the volume owner");
      expect(thrown.statusCode).toBe(400);
      expect(thrown.details).toEqual({ field: "userId" });
    });

    test("compares the owner as a string, so a numeric id matches", () => {
      useVolume("6");

      expect(resolveWorkspaceDir(TASK_AGENT, 6, "c_9")).toBe(path.join(ROOT, "c_9"));
      expect(() => resolveWorkspaceDir(TASK_AGENT, 7, "c_9")).toThrow(ValidationError);
    });

    test("still rejects other users on the agent store paths", () => {
      expect(() => getAgentStorePath("u_other", 7)).toThrow(ValidationError);
      expect(() => getProjectStoreRoot("u_other", NORMAL_PROJECT)).toThrow(ValidationError);
    });

    test("drops the user level for the agent store", () => {
      expect(getAgentStorePath("u_1", 7)).toBe(path.join(ROOT, ".agent-store", "7"));
      expect(getProjectStoreRoot("u_1", NORMAL_PROJECT)).toBe(
        path.join(ROOT, ".agent-store", "np-p_1")
      );
    });

    test("an explicit bound directory still wins over the default layout", () => {
      const bound = { ...TASK_AGENT, workspacePath: path.join(tmpRoot, "bound") };

      expect(resolveWorkspaceDir(bound, "u_1", "c_9")).toBe(bound.workspacePath);
    });

    test("creates the workspace directly under the volume root", async () => {
      config.COMPUTER_WORKSPACE_DIR = tmpRoot;

      const workspaceDir = await ensureWorkspaceDir(TASK_AGENT, "u_1", "c_9", "test");

      expect(workspaceDir).toBe(path.join(tmpRoot, "c_9"));
      expect(fs.existsSync(workspaceDir)).toBe(true);
      // 第二棵树（{根}/{userId}/…）不能出现：agent 在 {根}/{cId} 下工作，出现即读写分裂。
      expect(fs.existsSync(path.join(tmpRoot, "u_1"))).toBe(false);
      expect(resolveLogDir(TASK_AGENT, "u_1", "c_9")).toBe(path.join(workspaceDir, ".logs"));
    });
  });

  describe("pushSkillsToWorkspace symlink probe", () => {
    test("looks under the user directory on a shared volume", async () => {
      useVolume("");
      const lstatSpy = jest.spyOn(fs, "lstatSync");

      // 只传 agentId、不传技能包：探测之后会以"file or skillUrls cannot both be empty"结束。
      await expect(pushSkillsToWorkspace("u_1", "c_9", null, [], 7)).rejects.toThrow(ValidationError);

      expect(probedSkillsPath(lstatSpy)).toBe(path.join(ROOT, "u_1", "c_9"));
    });

    test("looks directly under the volume root on a single-user volume", async () => {
      useVolume("u_1");
      const lstatSpy = jest.spyOn(fs, "lstatSync");

      await expect(pushSkillsToWorkspace("u_1", "c_9", null, [], 7)).rejects.toThrow(ValidationError);

      expect(probedSkillsPath(lstatSpy)).toBe(path.join(ROOT, "c_9"));
    });
  });

  describe("upload temporary directory", () => {
    /** 发一次 multipart 上传：字段在前时 multer 解析得到 userId/cId，文件在前时拿不到。 */
    async function upload({ fieldsFirst }) {
      config.COMPUTER_WORKSPACE_DIR = tmpRoot;
      const mkdirSpy = jest.spyOn(fs, "mkdirSync");
      const app = express();
      app.use("/api/computer", computerRouter);
      app.use((err, req, res, next) => {
        res.status(err.statusCode || 500).json({ message: err.message });
      });

      const fields = [
        ["userId", "u_1"],
        ["cId", "c_9"],
      ];
      const send = () => {
        let post = request(app).post("/api/computer/import-project");
        if (!fieldsFirst) {
          post = post.attach("file", Buffer.from("not a zip"), { filename: "notes.txt" });
        }
        for (const [name, value] of fields) {
          post = post.field(name, value);
        }
        if (fieldsFirst) {
          post = post.attach("file", Buffer.from("not a zip"), { filename: "notes.txt" });
        }
        return post;
      };

      // 非 zip 被业务校验拒绝；临时目录在此之前已经由 multer 建好。
      const response = await send();
      expect(response.status).toBe(400);

      const tempDirs = mkdirSpy.mock.calls.map(([dir]) => String(dir)).filter((dir) => dir.endsWith(".tmp"));
      expect(tempDirs).toHaveLength(1);
      return tempDirs[0];
    }

    test("shared volume: {COMPUTER_WORKSPACE_DIR}/{userId}/{cId}/.tmp", async () => {
      useVolume("");

      expect(await upload({ fieldsFirst: true })).toBe(path.join(tmpRoot, "u_1", "c_9", ".tmp"));
    });

    test("single-user volume: {COMPUTER_WORKSPACE_DIR}/{cId}/.tmp", async () => {
      useVolume("u_1");

      expect(await upload({ fieldsFirst: true })).toBe(path.join(tmpRoot, "c_9", ".tmp"));
    });

    test("single-user volume: no owner check on the placeholder user id", async () => {
      useVolume("u_1");

      // multipart body 还没解析时 userId 只是占位的 unknown，这里不能按属主不符拒绝上传。
      expect(await upload({ fieldsFirst: false })).toBe(path.join(tmpRoot, "unknown", ".tmp"));
    });

    test("shared volume: placeholder ids stay two levels deep", async () => {
      useVolume("");

      expect(await upload({ fieldsFirst: false })).toBe(path.join(tmpRoot, "unknown", "unknown", ".tmp"));
    });
  });
});
