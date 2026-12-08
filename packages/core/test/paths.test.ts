import { describe, expect, it } from "vitest";
import { agentDirs, projectDirs, projectId, settingsFile, type PathEnv } from "../src/paths.js";

const win = (env: PathEnv["env"] = {}): PathEnv => ({
  platform: "win32",
  env,
  homedir: "C:\\Users\\dev",
});

describe("agentDirs", () => {
  it("Windows 는 설정을 APPDATA, 데이터를 LOCALAPPDATA 에 둔다", () => {
    const dirs = agentDirs(win({ APPDATA: "C:\\R", LOCALAPPDATA: "C:\\L" }));
    expect(dirs).toEqual({ configDir: "C:\\R\\CodeAgent", dataDir: "C:\\L\\CodeAgent" });
    expect(settingsFile(dirs, "win32")).toBe("C:\\R\\CodeAgent\\settings.json");
  });

  it("환경변수가 없거나 비어 있으면 홈 아래 기본 위치를 쓴다", () => {
    expect(agentDirs(win({ APPDATA: " " }))).toEqual({
      configDir: "C:\\Users\\dev\\AppData\\Roaming\\CodeAgent",
      dataDir: "C:\\Users\\dev\\AppData\\Local\\CodeAgent",
    });
  });

  it("CODEAGENT_HOME 이 있으면 둘 다 그 아래로 옮긴다", () => {
    const dirs = agentDirs(win({ CODEAGENT_HOME: "D:\\agent", APPDATA: "C:\\R" }));
    expect(dirs).toEqual({ configDir: "D:\\agent\\config", dataDir: "D:\\agent\\data" });
  });

  it("Windows 가 아니면 XDG 규칙을 따른다", () => {
    const dirs = agentDirs({ platform: "linux", env: {}, homedir: "/home/dev" });
    expect(dirs).toEqual({
      configDir: "/home/dev/.config/codeagent",
      dataDir: "/home/dev/.local/share/codeagent",
    });
  });
});

describe("projectId", () => {
  it("Windows 는 대소문자·끝 구분자·구분자 종류가 달라도 같은 ID 다", () => {
    const a = projectId("D:\\Work\\Shop", "win32");
    expect(projectId("d:\\work\\shop\\", "win32")).toBe(a);
    expect(projectId("D:/Work/Shop/", "win32")).toBe(a);
    expect(a).toMatch(/^[0-9a-f]{16}$/);
  });

  it("다른 폴더는 다른 ID 다", () => {
    expect(projectId("D:\\Work\\Shop", "win32")).not.toBe(projectId("D:\\Work\\Shop2", "win32"));
  });

  it("드라이브 루트도 ID 를 만든다", () => {
    expect(projectId("D:\\", "win32")).toMatch(/^[0-9a-f]{16}$/);
    expect(projectId("D:\\", "win32")).toBe(projectId("d:/", "win32"));
  });

  it("POSIX 는 대소문자를 구분한다", () => {
    expect(projectId("/work/Shop", "linux")).not.toBe(projectId("/work/shop", "linux"));
  });
});

describe("projectDirs", () => {
  it("체크포인트와 로그는 데이터 폴더의 프로젝트 ID 아래에 있다", () => {
    const dirs = { configDir: "C:\\R\\CodeAgent", dataDir: "C:\\L\\CodeAgent" };
    const project = projectDirs(dirs, "D:\\Work\\Shop", "win32");
    expect(project.root).toBe(`C:\\L\\CodeAgent\\projects\\${project.id}`);
    expect(project.checkpoints).toBe(`${project.root}\\checkpoints`);
    expect(project.logs).toBe(`${project.root}\\logs`);
  });
});
