import { describe, it, expect, vi, beforeEach } from "vitest";
import { SSHSandbox } from "./ssh-sandbox";
import { SandboxManager } from "./sandbox-manager";

describe("SSHSandbox", () => {
  describe("constructor", () => {
    it("should accept SSH config", () => {
      const ssh = new SSHSandbox({
        host: "192.168.1.100",
        port: 22,
        user: "testuser",
        password: "testpass",
      });

      expect(ssh).toBeDefined();
    });

    it("should use default port 22", () => {
      const ssh = new SSHSandbox({
        host: "192.168.1.100",
        user: "testuser",
      });

      expect(ssh).toBeDefined();
    });
  });

  describe("isAvailable", () => {
    it("should return false when SSH is not available", async () => {
      const ssh = new SSHSandbox({
        host: "127.0.0.1",
        port: 59999,
        user: "nonexistent",
        password: "wrong",
      });

      const available = await ssh.isAvailable();
      expect(available).toBe(false);
    });
  });

  describe("execute", () => {
    it("should return error when SSH is not available", async () => {
      const ssh = new SSHSandbox({
        host: "127.0.0.1",
        port: 59999,
        user: "nonexistent",
        password: "wrong",
      });

      const result = await ssh.execute("echo hello");
      expect(result.success).toBe(false);
      expect(result.exitCode).not.toBe(0);
    });
  });

  describe("dispose", () => {
    it("should reset availability state", async () => {
      const ssh = new SSHSandbox({
        host: "127.0.0.1",
        port: 59999,
        user: "testuser",
      });

      await ssh.isAvailable();
      ssh.dispose();
    });
  });
});

describe("SandboxManager", () => {
  let manager: SandboxManager;

  beforeEach(() => {
    manager = new SandboxManager();
  });

  describe("createSession", () => {
    it("should create a Docker session (when Docker unavailable)", async () => {
      try {
        const session = await manager.createSession({ backend: "docker" });
        expect(session.backend).toBe("docker");
        expect(session.id).toMatch(/^sandbox-/);
      } catch (err) {
        expect((err as Error).message).toContain("Docker is not available");
      }
    });

    it("should create an SSH session (when SSH unavailable)", async () => {
      try {
        const session = await manager.createSession({
          backend: "ssh",
          ssh: {
            host: "127.0.0.1",
            port: 59999,
            user: "testuser",
            password: "testpass",
          },
        });
        expect(session.backend).toBe("ssh");
      } catch (err) {
        expect((err as Error).message).toContain("not available");
      }
    });

    it("should reject SSH session without config", async () => {
      await expect(
        manager.createSession({ backend: "ssh" })
      ).rejects.toThrow("SSH config is required");
    });
  });

  describe("execute", () => {
    it("should return error for unknown session", async () => {
      const result = await manager.execute("nonexistent", ["echo", "hello"]);
      expect(result.success).toBe(false);
      expect(result.error).toBe("Session not found");
    });
  });

  describe("executeScript", () => {
    it("should return error for unknown session", async () => {
      const result = await manager.executeScript("nonexistent", "console.log(1)");
      expect(result.success).toBe(false);
      expect(result.error).toBe("Session not found");
    });
  });

  describe("listSessions", () => {
    it("should list active sessions", async () => {
      expect(manager.listSessions()).toEqual([]);
    });
  });

  describe("listBackends", () => {
    it("should list available backends", async () => {
      const backends = await manager.listBackends();
      expect(backends.length).toBe(7);
      expect(backends.map((b) => b.type).sort()).toEqual(["daytona", "docker", "modal", "process", "singularity", "ssh", "vercel_sandbox"]);
    });
  });

  describe("destroySession", () => {
    it("should handle destroying nonexistent session", async () => {
      await expect(manager.destroySession("nonexistent")).resolves.toBeUndefined();
    });
  });

  describe("dispose", () => {
    it("should clean up all resources", async () => {
      await manager.dispose();
      expect(manager.listSessions()).toEqual([]);
    });
  });
  describe("审计 2026-12-24 P1-2：runScript 解释器标志", () => {
    it("python 使用 -c（旧实现 -e：python 无此选项，脚本从不执行）", async () => {
      const ssh = new SSHSandbox({ host: "h", user: "u" });
      const spy = vi.spyOn(ssh, "execute").mockResolvedValue({
        success: true, exitCode: 0, stdout: "", stderr: "", durationMs: 0, timedOut: false,
      });
      await ssh.runScript("print(1)", { interpreter: "python3" });
      expect(spy.mock.calls[0][0]).toMatch(/^python3 -c '/);
    });

    it("node 使用 -e（执行而非只做语法检查）", async () => {
      const ssh = new SSHSandbox({ host: "h", user: "u" });
      const spy = vi.spyOn(ssh, "execute").mockResolvedValue({
        success: true, exitCode: 0, stdout: "", stderr: "", durationMs: 0, timedOut: false,
      });
      await ssh.runScript("console.log(1)");
      expect(spy.mock.calls[0][0]).toMatch(/^node -e '/);
    });
  });


  describe("审计 2026-12-24 P2-7：runSSH 输出跨 chunk 不得出现 U+FFFD", () => {
    it("大段中文 stdout/stderr 逐字节完整（旧实现逐 chunk toString 腐蚀）", async () => {
      const os = await import("node:os");
      const fs = await import("node:fs");
      const path = await import("node:path");
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fake-ssh-"));
      const shim = path.join(dir, "ssh");
      // 伪 ssh：把约 300KB 中文（远超 64KB 管道块）写到 stdout/stderr，正常退出
      fs.writeFileSync(
        shim,
        `#!${process.execPath}\n` +
          `process.stdout.write("中".repeat(100000));\n` +
          `process.stderr.write("文".repeat(100000));\n`,
        { mode: 0o755 },
      );
      const origPath = process.env.PATH;
      process.env.PATH = `${dir}${path.delimiter}${origPath}`;
      try {
        const ssh = new SSHSandbox({ host: "h", user: "u", port: 22 });
        const r = await ssh.execute("true", { timeoutMs: 15_000 });
        expect(r.stdout.includes("\uFFFD")).toBe(false);
        expect(r.stderr.includes("\uFFFD")).toBe(false);
        expect(r.stdout).toBe("中".repeat(100000));
        expect(r.stderr).toBe("文".repeat(100000));
      } finally {
        process.env.PATH = origPath;
        fs.rmSync(dir, { recursive: true, force: true });
      }
    }, 30_000);
  });

});
