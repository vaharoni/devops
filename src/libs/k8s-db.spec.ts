import { afterEach, describe, expect, it, vi } from "vitest";
import { CommandExecutor } from "../cli/common";
import { findPrimaryPod } from "./k8s-db";

function mockKubectl(result: { statusCode: number; stdout: string; stderr: string }) {
  // exec() is overloaded; the mock stands in for the asObject form
  return vi.spyOn(CommandExecutor.prototype, "exec").mockReturnValue(result as never);
}

describe("findPrimaryPod", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("returns the pod that has the primary role, even when it is not pod 0", () => {
    mockKubectl({ statusCode: 0, stdout: "pod/db-production-1\n", stderr: "" });
    expect(findPrimaryPod("db-production")).toBe("pod/db-production-1");
  });

  it("throws when no pod is the primary", () => {
    mockKubectl({ statusCode: 0, stdout: "", stderr: "" });
    expect(() => findPrimaryPod("db-production")).toThrow("no pod has the primary role");
  });

  it("throws when more than one pod claims the role", () => {
    mockKubectl({ statusCode: 0, stdout: "pod/a-0\npod/a-1\n", stderr: "" });
    expect(() => findPrimaryPod("a")).toThrow("pod/a-0, pod/a-1");
  });

  it("passes on kubectl's error", () => {
    mockKubectl({ statusCode: 1, stdout: "", stderr: "connection refused" });
    expect(() => findPrimaryPod("a")).toThrow("connection refused");
  });
});
