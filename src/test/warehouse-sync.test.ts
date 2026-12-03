import { webcrypto } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { bootstrapWarehouseSync } from "@/lib/warehouse-sync-bridge";

const storageMocks = vi.hoisted(() => {
  let storedJson = "";
  const upload = vi.fn(async (_path: string, blob: Blob) => {
    storedJson = await new Promise<string>((resolve) => {
      const reader = new FileReader();
      reader.addEventListener("load", () => resolve(String(reader.result)));
      reader.readAsText(blob);
    });
    return { data: { path: "warehouse/current.json" }, error: null };
  });
  const download = vi.fn(async () => ({
    data: { arrayBuffer: async () => new TextEncoder().encode(storedJson).buffer },
    error: null,
  }));

  return {
    upload,
    download,
    from: vi.fn(() => ({ upload, download })),
    storedJson: () => storedJson,
  };
});

vi.mock("@/integrations/supabase/client", () => ({
  supabase: { storage: { from: storageMocks.from } },
}));

import { saveWarehouseJsonToStorage } from "@/routes/_authenticated/kho";

type TestWindow = Window & {
  __VIETCASA_WAREHOUSE_SAVE__?: typeof saveWarehouseJsonToStorage;
  CloudSync?: { pushLatest?: () => Promise<boolean> };
  S?: unknown;
  DIRTY?: boolean;
  valid?: (value: unknown) => boolean;
};

type ParentMessage = {
  type?: unknown;
  requestId?: unknown;
  json?: unknown;
  byteLength?: unknown;
  sha256?: unknown;
  status?: unknown;
  detail?: unknown;
};

describe("warehouse sync bridge", () => {
  const testWindow = window as unknown as TestWindow;

  afterEach(() => {
    window.removeEventListener("message", handleParentMessage);
    delete testWindow.__VIETCASA_WAREHOUSE_SAVE__;
    delete testWindow.CloudSync;
    delete testWindow.S;
    delete testWindow.DIRTY;
    delete testWindow.valid;
    vi.clearAllMocks();
  });

  let handleParentMessage: (event: MessageEvent) => void;

  it("round-trips a 750KB warehouse JSON snapshot through the direct save handler", async () => {
    Object.defineProperty(globalThis, "crypto", { configurable: true, value: webcrypto });

    const cloudSync: { pushLatest?: () => Promise<boolean> } = {};
    testWindow.S = { products: [], txns: [] };
    testWindow.DIRTY = false;
    testWindow.CloudSync = cloudSync;
    testWindow.valid = (value: unknown) => Boolean(
      value
        && typeof value === "object"
        && !Array.isArray(value)
        && Array.isArray((value as { products?: unknown }).products)
        && Array.isArray((value as { txns?: unknown }).txns),
    );
    testWindow.__VIETCASA_WAREHOUSE_SAVE__ = saveWarehouseJsonToStorage;

    let finishHydration!: () => void;
    let latestStatusDetail = "";
    let saveRequestSeen = false;
    const hydrationComplete = new Promise<void>((resolve) => {
      finishHydration = resolve;
    });

    handleParentMessage = (event) => {
      if (!event.data || typeof event.data !== "object") return;
      const message = event.data as ParentMessage;
      if (message.type === "warehouse-save-request") {
        saveRequestSeen = true;
      } else if (message.type === "warehouse-load-request" && typeof message.requestId === "string") {
        const reply = (data: Record<string, unknown>) => window.dispatchEvent(new MessageEvent("message", {
          data,
          source: window,
          origin: "null",
        }));
        reply({
          type: "warehouse-request-ack",
          requestId: message.requestId,
          ok: true,
        });
        reply({
          type: "warehouse-load-result",
          requestId: message.requestId,
          ok: true,
          json: message.json,
          byteLength: message.byteLength,
          sha256: message.sha256,
        });
      } else if (message.type === "warehouse-sync-status" && message.status === "ok") {
        finishHydration();
      } else if (message.type === "warehouse-sync-status" && message.status === "error") {
        latestStatusDetail = String(message.detail ?? "");
      }
    };
    window.addEventListener("message", handleParentMessage);

    bootstrapWarehouseSync();
    await hydrationComplete;

    const snapshot = {
      products: [{ id: "large-product", description: "x".repeat(750 * 1024) }],
      txns: [],
    };
    const expectedJson = JSON.stringify(snapshot);
    expect(new TextEncoder().encode(expectedJson).byteLength).toBeGreaterThanOrEqual(750 * 1024);
    testWindow.S = snapshot;

    const savePromise = cloudSync.pushLatest!();
    const didSave = await savePromise;
    if (!didSave) {
      throw new Error(`Save failed: ${latestStatusDetail}; Storage.from calls: ${storageMocks.from.mock.calls.length}; upload calls: ${storageMocks.upload.mock.calls.length}`);
    }

    expect(storageMocks.from).toHaveBeenCalledWith("warehouse-data");
    expect(saveRequestSeen).toBe(false);
    expect(storageMocks.upload).toHaveBeenCalledWith(
      "warehouse/current.json",
      expect.any(Blob),
      { upsert: true, contentType: "application/json" },
    );
    const uploadedBlob = storageMocks.upload.mock.calls[0]?.[1];
    expect(uploadedBlob).toBeInstanceOf(Blob);
    expect(storageMocks.storedJson()).toBe(expectedJson);
    expect(storageMocks.download).toHaveBeenCalledWith("warehouse/current.json");
  });
});
