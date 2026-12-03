type WarehouseData = Record<string, unknown> & {
  products: unknown[];
  txns: unknown[];
};

type SyncStatus = "syncing" | "ok" | "error";

declare const CloudSync: {
  updateUI: (state?: string, message?: string) => void;
  pullLatest: (options?: Record<string, unknown>) => Promise<boolean>;
  pushLatest: (options?: Record<string, unknown>) => Promise<boolean>;
  schedulePush: (force?: boolean) => Promise<boolean> | void;
  retry: () => Promise<boolean>;
  [key: string]: unknown;
};
declare let S: WarehouseData;
declare let DIRTY: boolean;
declare function valid(data: unknown): data is WarehouseData;
declare function persist(data: WarehouseData): boolean;

type WarehouseWindow = Window & {
  closeModal?: () => void;
  go?: (page: string) => void;
  rerender?: () => void;
  renderTxn?: (...args: unknown[]) => void;
  renderHistory?: (...args: unknown[]) => void;
  renderRevenue?: (...args: unknown[]) => void;
  renderProducts?: (...args: unknown[]) => void;
  renderReport?: (...args: unknown[]) => void;
  renderDashboard?: (...args: unknown[]) => void;
  renderRecent?: (...args: unknown[]) => void;
  renderRecentIn?: (...args: unknown[]) => void;
  renderRecentOut?: (...args: unknown[]) => void;
  printDoc?: (doc: string) => void;
  toast?: (message: string, type?: string) => void;
  __warehouseRemoteDataLoaded?: boolean;
  __warehouseInitialPageRendered?: boolean;
};

type WarehouseParentWindow = Window & {
  __VIETCASA_WAREHOUSE_SAVE__?: (jsonStr: string) => Promise<Record<string, unknown>>;
};

/** Runs inside the warehouse iframe and sends the unchanged JSON to its parent. */
export function bootstrapWarehouseSync() {
  const frameWindow = window as WarehouseWindow;
  const originalToast = frameWindow.toast?.bind(window);
  const originalCloseModal = frameWindow.closeModal?.bind(window);
  const originalPrintDoc = frameWindow.printDoc?.bind(window);
  const originalRenderers: Record<string, (...args: unknown[]) => void> = {};
  const rendererNames = [
    "rerender",
    "renderTxn",
    "renderHistory",
    "renderRevenue",
    "renderProducts",
    "renderReport",
    "renderDashboard",
    "renderRecent",
    "renderRecentIn",
    "renderRecentOut",
  ];
  const disabledState = new WeakMap<HTMLButtonElement | HTMLInputElement, boolean>();
  const pendingRequests = new Map<
    string,
    {
      replyType: string;
      acknowledgmentType: string;
      resolve: (data: Record<string, unknown>) => void;
      reject: (error: Error) => void;
      timeout: number;
    }
  >();
  const saveWaiters: Array<(saved: boolean) => void> = [];
  let syncStatus: SyncStatus = "syncing";
  let statusDetail = "Đang tải dữ liệu kho từ Supabase";
  let isRemoteHydrated = false;
  let initialPageRendered = false;
  let latestSaveBytes = 0;
  let hasPendingChanges = false;
  let saveQueued = false;
  let saveTimer: number | null = null;
  let activeSave: Promise<void> | null = null;
  let hydrationPromise: Promise<boolean> | null = null;
  let revision = 0;

  const clone = <T,>(value: T): T => JSON.parse(JSON.stringify(value)) as T;
  const isRecord = (value: unknown): value is Record<string, unknown> =>
    Boolean(value) && typeof value === "object" && !Array.isArray(value);

  function formatBytes(size: number) {
    return size >= 1024 * 1024
      ? `${(size / (1024 * 1024)).toFixed(2)} MB`
      : `${Math.max(1, Math.round(size / 1024))} KB`;
  }

  function formatSavedAt() {
    return new Intl.DateTimeFormat("vi-VN", {
      timeZone: "Asia/Ho_Chi_Minh",
      hour: "2-digit",
      minute: "2-digit",
      day: "2-digit",
      month: "2-digit",
      year: "numeric",
      hourCycle: "h23",
    }).format(new Date());
  }

  function errorMessage(error: unknown, fallback: string) {
    if (error instanceof Error) return error.message;
    if (error && typeof error === "object" && "message" in error && typeof error.message === "string") {
      return error.message;
    }
    return fallback;
  }

  async function sha256Hex(json: string) {
    const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(json));
    return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
  }

  function refreshWarehouseUi() {
    if (!initialPageRendered && frameWindow.go) {
      frameWindow.go((window.location.hash || "#dashboard").slice(1));
      initialPageRendered = true;
      frameWindow.__warehouseInitialPageRendered = true;
    } else {
      originalRenderers.rerender?.([]);
    }
    const globals = window as unknown as Record<string, unknown>;
    if (typeof globals.refreshChrome === "function") globals.refreshChrome();
    if (typeof globals.refreshSave === "function") globals.refreshSave();
  }

  function setStatus(status: SyncStatus, detail = "") {
    syncStatus = status;
    statusDetail = detail;
    const labels: Record<SyncStatus, string> = {
      syncing: "Đang đồng bộ...",
      ok: "Đã lưu Supabase",
      error: "Lỗi lưu Supabase",
    };
    const dot = document.getElementById("syncDot");
    const text = document.getElementById("syncTxt");
    const retryButton = document.getElementById("syncNowBtn");
    if (dot) dot.className = `sync-dot ${status === "ok" ? "ok" : status === "syncing" ? "syncing" : "err"}`;
    if (text) {
      const bold = document.createElement("b");
      bold.textContent = labels[status];
      const small = document.createElement("small");
      small.textContent = detail;
      text.replaceChildren(bold, small);
    }
    retryButton?.classList.toggle("spin", status === "syncing");
    refreshButtonLock();
    try {
      window.parent.postMessage(
        { type: "warehouse-sync-status", status, detail },
        "*",
      );
    } catch {
      // The parent displays the same status in the warehouse toolbar.
    }
  }

  function requestParent(type: string, replyType: string, payload: Record<string, unknown>) {
    return new Promise<Record<string, unknown>>((resolve, reject) => {
      const requestId = `warehouse-${Date.now()}-${Math.random().toString(36).slice(2)}`;
      const timeout = window.setTimeout(() => {
        pendingRequests.delete(requestId);
        reject(new Error("Ứng dụng kho không hoàn tất yêu cầu trong 30 giây. Hãy thử kết nối lại."));
      }, 30_000);
      pendingRequests.set(requestId, {
        replyType,
        acknowledgmentType: "warehouse-request-ack",
        resolve,
        reject,
        timeout,
      });
      try {
        window.parent.postMessage({ type, requestId, ...payload }, "*");
      } catch (error) {
        window.clearTimeout(timeout);
        pendingRequests.delete(requestId);
        reject(new Error(errorMessage(error, "Không thể gửi gói dữ liệu kho qua postMessage.")));
      }
    });
  }

  async function validateJson(json: unknown, byteLength: unknown, sha256: unknown) {
    if (typeof json !== "string") throw new Error("Supabase trả về dữ liệu kho không phải chuỗi JSON.");
    const actualBytes = new TextEncoder().encode(json).byteLength;
    if (byteLength !== actualBytes) {
      throw new Error(`Gói JSON bị thiếu dữ liệu khi truyền (${actualBytes} / ${String(byteLength)} byte).`);
    }
    const actualHash = await sha256Hex(json);
    if (sha256 !== actualHash) throw new Error("Mã kiểm tra JSON không khớp; dữ liệu chưa được xác nhận.");
    let data: unknown;
    try {
      data = JSON.parse(json);
    } catch {
      throw new Error("Dữ liệu kho nhận được không phải JSON hợp lệ.");
    }
    if (!valid(data)) throw new Error("Dữ liệu kho không đúng cấu trúc hiện tại (products/txns).");
    return { data: clone(data), byteLength: actualBytes, sha256: actualHash };
  }

  async function requestHydration() {
    if (hydrationPromise) return hydrationPromise;
    setStatus("syncing", "Đang tải dữ liệu kho từ Supabase...");
    hydrationPromise = (async () => {
      try {
        const json = JSON.stringify(S);
        const byteLength = new TextEncoder().encode(json).byteLength;
        const sha256 = await sha256Hex(json);
        const response = await requestParent("warehouse-load-request", "warehouse-load-result", {
          json,
          byteLength,
          sha256,
        });
        if (response.ok !== true) {
          throw new Error(typeof response.error === "string" ? response.error : "Không thể tải dữ liệu kho từ Supabase.");
        }
        const payload = await validateJson(response.json, response.byteLength, response.sha256);
        S = payload.data;
        DIRTY = false;
        hasPendingChanges = false;
        latestSaveBytes = payload.byteLength;
        isRemoteHydrated = true;
        frameWindow.__warehouseRemoteDataLoaded = true;
        refreshWarehouseUi();
        setStatus("ok", `Đã tải ${formatBytes(payload.byteLength)} từ Supabase · ${formatSavedAt()}`);
        return true;
      } catch (error) {
        const message = error instanceof Error ? error.message : "Không thể tải dữ liệu kho từ Supabase.";
        setStatus("error", message);
        originalToast?.(message, "err");
        return false;
      } finally {
        hydrationPromise = null;
      }
    })();
    return hydrationPromise;
  }

  async function sendSnapshot() {
    const snapshotRevision = revision;
    const json = JSON.stringify(S);
    const byteLength = new TextEncoder().encode(json).byteLength;
    const sha256 = await sha256Hex(json);
    setStatus("syncing", `Đang lưu ${formatBytes(byteLength)} lên Supabase...`);
    let directSave: WarehouseParentWindow["__VIETCASA_WAREHOUSE_SAVE__"];
    let parentAccessible = false;
    try {
      directSave = (window.parent as WarehouseParentWindow).__VIETCASA_WAREHOUSE_SAVE__;
      parentAccessible = true;
    } catch {
      // Access to parent properties is blocked for a cross-origin frame.
    }
    let response: Record<string, unknown>;
    if (typeof directSave === "function") {
      response = await directSave(json);
    } else if (parentAccessible) {
      throw new Error("The warehouse save handler is unavailable in the parent window.");
    } else {
      response = await requestParent("warehouse-save-request", "warehouse-save-result", {
        json,
        byteLength,
        sha256,
      });
    }
    if (response["ok"] !== true) {
      throw new Error(typeof response["error"] === "string" ? response["error"] : "Supabase không xác nhận đã lưu dữ liệu kho.");
    }
    if (
      (response["byteLength"] !== undefined && response["byteLength"] !== byteLength)
      || (response["sha256"] !== undefined && response["sha256"] !== sha256)
    ) {
      throw new Error("Dữ liệu lưu trên Supabase không khớp với JSON đã gửi; bản lưu chưa được xác nhận.");
    }
    latestSaveBytes = byteLength;
    if (snapshotRevision === revision) {
      DIRTY = false;
      hasPendingChanges = false;
      setStatus("ok", `Đã lưu ${formatBytes(byteLength)} lên Supabase · ${formatSavedAt()}`);
    }
  }

  function flushSaveQueue() {
    if (activeSave || !saveQueued || !isRemoteHydrated) return activeSave || Promise.resolve();
    if (saveTimer !== null) {
      window.clearTimeout(saveTimer);
      saveTimer = null;
    }
    saveQueued = false;
    activeSave = (async () => {
      let latestSucceeded = false;
      while (true) {
        saveQueued = false;
        try {
          await sendSnapshot();
          latestSucceeded = true;
        } catch (error) {
          latestSucceeded = false;
          const message = error instanceof Error ? error.message : "Không thể lưu dữ liệu kho lên Supabase.";
          DIRTY = true;
          hasPendingChanges = true;
          setStatus("error", message);
          originalToast?.(message, "err");
        }
        if (!saveQueued) break;
      }
      return latestSucceeded;
    })().then((saved) => {
      activeSave = null;
      if (saveQueued) {
        void flushSaveQueue();
      } else {
        saveWaiters.splice(0).forEach((resolve) => resolve(saved));
      }
    });
    return activeSave;
  }

  function scheduleSave() {
    if (!isRemoteHydrated) {
      const message = "Chưa tải được dữ liệu từ Supabase; thay đổi chưa được lưu.";
      setStatus("error", message);
      return Promise.resolve(false);
    }
    revision += 1;
    DIRTY = true;
    hasPendingChanges = true;
    saveQueued = true;
    const promise = new Promise<boolean>((resolve) => saveWaiters.push(resolve));
    if (saveTimer !== null) window.clearTimeout(saveTimer);
    saveTimer = window.setTimeout(() => void flushSaveQueue(), 250);
    return promise;
  }

  function isSubmitControl(element: Element): element is HTMLButtonElement | HTMLInputElement {
    if (!(element instanceof HTMLButtonElement || element instanceof HTMLInputElement)) return false;
    if (element instanceof HTMLButtonElement && element.type === "submit") return true;
    if (element instanceof HTMLInputElement && !["button", "submit", "file"].includes(element.type)) return false;
    const action = element.getAttribute("onclick") || "";
    return element.id === "restoreFile"
      || /\b(save|submit|delete|delProduct|delTxn|remove|clear|reset|apply|restore|import)[\w$]*\s*\(/i.test(action);
  }

  function isRetryControl(element: HTMLButtonElement | HTMLInputElement) {
    return (element.getAttribute("onclick") || "").includes("CloudSync.retry");
  }

  function refreshButtonLock() {
    document.querySelectorAll("button, input[type='button'], input[type='submit'], input[type='file']").forEach((node) => {
      if (!(node instanceof HTMLButtonElement || node instanceof HTMLInputElement) || !isSubmitControl(node)) return;
      const shouldDisable = !isRemoteHydrated && !isRetryControl(node);
      if (shouldDisable) {
        if (!disabledState.has(node)) disabledState.set(node, node.disabled);
        node.disabled = true;
      } else if (disabledState.has(node)) {
        node.disabled = disabledState.get(node) ?? false;
        disabledState.delete(node);
      }
    });
  }

  window.addEventListener("message", (event: MessageEvent) => {
    if (event.source !== window.parent || !isRecord(event.data)) return;
    if (typeof event.data.requestId !== "string") return;
    const pending = pendingRequests.get(event.data.requestId);
    if (!pending) return;
    if (event.data.type === pending.acknowledgmentType) {
      if (event.data.ok !== true) {
        window.clearTimeout(pending.timeout);
        pendingRequests.delete(event.data.requestId);
        pending.reject(new Error(typeof event.data.error === "string"
          ? event.data.error
          : "Ứng dụng kho không xác nhận đã nhận gói dữ liệu."));
        return;
      }
      window.clearTimeout(pending.timeout);
      pending.timeout = window.setTimeout(() => {
        pendingRequests.delete(event.data.requestId as string);
        pending.reject(new Error("Supabase không hoàn tất xử lý gói dữ liệu trong 30 giây."));
      }, 30_000);
      return;
    }
    if (event.data.type !== pending.replyType) return;
    window.clearTimeout(pending.timeout);
    pendingRequests.delete(event.data.requestId);
    pending.resolve(event.data);
  });

  CloudSync.updateUI = () => {
    const currentStatus = syncStatus;
    const currentDetail = statusDetail;
    setStatus(currentStatus, currentDetail);
  };
  CloudSync.pullLatest = requestHydration;
  CloudSync.pushLatest = scheduleSave;
  CloudSync.schedulePush = scheduleSave;
  CloudSync.retry = () => isRemoteHydrated ? scheduleSave() : requestHydration();

  if (frameWindow.toast) {
    frameWindow.toast = (message: string, type?: string) => originalToast?.(message, type);
  }
  if (frameWindow.closeModal && originalCloseModal) {
    frameWindow.closeModal = () => originalCloseModal();
  }
  if (frameWindow.printDoc && originalPrintDoc) {
    frameWindow.printDoc = (doc: string) => {
      if (syncStatus === "ok" && !hasPendingChanges) originalPrintDoc(doc);
      else originalToast?.("Hãy lưu thành công dữ liệu lên Supabase trước khi in.", "err");
    };
  }
  for (const name of rendererNames) {
    const renderer = frameWindow[name as keyof WarehouseWindow];
    if (typeof renderer !== "function") continue;
    const original = renderer as (...args: unknown[]) => void;
    originalRenderers[name] = original;
    (frameWindow as unknown as Record<string, unknown>)[name] = (...args: unknown[]) => original.apply(window, args);
  }

  document.addEventListener("click", (event) => {
    const target = event.target instanceof Element ? event.target.closest("button, input") : null;
    if (!(target instanceof HTMLButtonElement || target instanceof HTMLInputElement) || !isSubmitControl(target)) return;
    if (!isRemoteHydrated && !isRetryControl(target)) {
      event.preventDefault();
      event.stopImmediatePropagation();
    }
  }, true);

  new MutationObserver(refreshButtonLock).observe(document.body, { childList: true, subtree: true });
  window.addEventListener("offline", () => {
    if (hasPendingChanges) setStatus("error", "Mất kết nối mạng; thay đổi chưa được lưu lên Supabase.");
  });
  window.addEventListener("online", () => {
    if (hasPendingChanges && isRemoteHydrated) void scheduleSave();
    else if (!isRemoteHydrated) void requestHydration();
  });

  const style = document.createElement("style");
  style.textContent = "@keyframes warehouse-save-spin{to{transform:rotate(360deg)}}.warehouse-saving-spinner{display:inline-block;width:12px;height:12px;margin-right:6px;border:2px solid currentColor;border-right-color:transparent;border-radius:50%;vertical-align:-2px;animation:warehouse-save-spin .7s linear infinite}";
  document.head.append(style);
  latestSaveBytes = new TextEncoder().encode(JSON.stringify(S)).byteLength;
  void latestSaveBytes;
  refreshButtonLock();
  void requestHydration();
}

export function wrapWarehouseHtml(source: string, baseHref: string) {
  let wrapped = source.replace(
    /<head([^>]*)>/i,
    `<head$1><base href="${baseHref}"><script>window.__warehouseRemoteHydrationRequired=true;</script>`,
  );
  const bridgeScript = `<script>(${bootstrapWarehouseSync.toString()})();</script>`;
  wrapped = wrapped.replace(/<\/body>/i, `${bridgeScript}</body>`);
  return wrapped;
}
