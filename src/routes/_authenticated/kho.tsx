import { createFileRoute } from "@tanstack/react-router";
import { useEffect, useRef, useState } from "react";
import { TopBar } from "@/components/TopBar";
import { supabase } from "@/integrations/supabase/client";
import { wrapWarehouseHtml } from "@/lib/warehouse-sync-bridge";

const WAREHOUSE_BUCKET = "warehouse-data";
const WAREHOUSE_OBJECT = "warehouse/current.json";
const OFFLINE_BANNER_MESSAGE = "Mất kết nối Wi-Fi. Thay đổi chưa lưu sẽ được giữ trên màn hình này.";

type WarehouseData = Record<string, unknown> & {
  products: unknown[];
  txns: unknown[];
};

type WarehousePayload = {
  json: string;
  byteLength: number;
  sha256: string;
};

type StorageErrorLike = {
  message?: string;
  error?: string;
  details?: string;
  hint?: string;
  status?: string | number;
  statusCode?: string | number;
};

type WarehouseSaveResult = { ok: true } | { ok: false; error: string };

type WarehouseSaveWindow = Window & {
  __VIETCASA_WAREHOUSE_SAVE__?: (jsonStr: string) => Promise<WarehouseSaveResult>;
};

export const Route = createFileRoute("/_authenticated/kho")({
  head: () => ({
    meta: [
      { title: "Quản Lý Kho Xuất Nhập Tồn - Vietcasa" },
      { name: "description", content: "Quản lý kho xuất nhập tồn Webond Vietcasa." },
      { property: "og:title", content: "Quản Lý Kho Xuất Nhập Tồn - Vietcasa" },
      { property: "og:description", content: "Quản lý kho xuất nhập tồn Webond Vietcasa." },
    ],
  }),
  component: KhoPage,
});

function isWarehouseData(value: unknown): value is WarehouseData {
  return Boolean(
    value
      && typeof value === "object"
      && !Array.isArray(value)
      && Array.isArray((value as WarehouseData).products)
      && Array.isArray((value as WarehouseData).txns),
  );
}

async function sha256Hex(json: string) {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(json));
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

async function createPayload(json: string): Promise<WarehousePayload> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(json);
  } catch {
    throw new Error("Dữ liệu kho không phải JSON hợp lệ.");
  }
  if (!isWarehouseData(parsed)) {
    throw new Error("JSON kho không đúng cấu trúc hiện tại (products/txns); không ghi đè dữ liệu Supabase.");
  }
  return {
    json,
    byteLength: new TextEncoder().encode(json).byteLength,
    sha256: await sha256Hex(json),
  };
}

async function validateIncomingPayload(message: Record<string, unknown>): Promise<WarehousePayload> {
  if (typeof message.json !== "string") throw new Error("Gói JSON kho bị thiếu hoặc không đầy đủ.");
  const payload = await createPayload(message.json);
  if (message.byteLength !== payload.byteLength) {
    throw new Error(`Gói JSON kho bị cắt khi truyền (${payload.byteLength} / ${String(message.byteLength)} byte).`);
  }
  if (message.sha256 !== payload.sha256) {
    throw new Error("Mã kiểm tra JSON không khớp; Supabase chưa nhận bản dữ liệu này.");
  }
  return payload;
}

function storageFailure(action: string, error: unknown) {
  const storageError = error && typeof error === "object" ? error as StorageErrorLike : undefined;
  const detail = [
    storageError?.message || (error instanceof Error ? error.message : ""),
    storageError?.error,
    storageError?.details,
    storageError?.hint,
    storageError?.statusCode ? `status ${storageError.statusCode}` : storageError?.status ? `status ${storageError.status}` : "",
  ].filter(Boolean).join(" · ") || "Lỗi không xác định";
  if (/bucket not found/i.test(detail)) {
    return `Không tìm thấy Storage bucket “${WAREHOUSE_BUCKET}”. Hãy tạo bucket này trong Supabase rồi thử lại. Chi tiết: ${detail}`;
  }
  if (/row-level security|not authorized|permission denied|unauthorized/i.test(detail)) {
    return `Supabase từ chối quyền ${action}. Kiểm tra chính sách Storage cho người dùng đã đăng nhập. Chi tiết: ${detail}`;
  }
  return `Supabase không thể ${action}. Chi tiết: ${detail}`;
}

function isMissingWarehouseObject(error: unknown) {
  if (!error || typeof error !== "object") return false;
  const storageError = error as StorageErrorLike;
  return String(storageError.statusCode) === "404" && /object not found/i.test(storageError.message || "");
}

async function readWarehouseJson() {
  const { data, error } = await supabase.storage.from(WAREHOUSE_BUCKET).download(WAREHOUSE_OBJECT);
  if (error) throw error;
  const bytes = await data.arrayBuffer();
  return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
}

async function writeAndVerifyWarehouseJson(payload: WarehousePayload): Promise<WarehousePayload> {
  const storage = supabase.storage.from(WAREHOUSE_BUCKET);
  const { error } = await storage.upload(
    WAREHOUSE_OBJECT,
    new Blob([payload.json], { type: "application/json" }),
    { upsert: true, contentType: "application/json" },
  );
  if (error) throw error;

  let savedJson: string;
  try {
    const { data, error: verifyError } = await storage.download(WAREHOUSE_OBJECT);
    if (verifyError) throw verifyError;
    savedJson = new TextDecoder("utf-8", { fatal: true }).decode(await data.arrayBuffer());
  } catch (error) {
    throw error;
  }

  const savedPayload = await createPayload(savedJson);
  if (savedPayload.byteLength !== payload.byteLength || savedPayload.sha256 !== payload.sha256) {
    throw new Error(
      `Bản JSON đọc lại từ Supabase không khớp gói đã gửi (${savedPayload.byteLength} / ${payload.byteLength} byte).`,
    );
  }
  return savedPayload;
}

function errorMessage(error: unknown) {
  if (error instanceof Error) return error.message;
  if (error && typeof error === "object" && "message" in error && typeof error.message === "string") {
    return error.message;
  }
  return String(error);
}

export async function saveWarehouseJsonToStorage(jsonStr: string): Promise<WarehouseSaveResult> {
  try {
    const payload = await createPayload(jsonStr);
    await writeAndVerifyWarehouseJson(payload);
    return { ok: true };
  } catch (error) {
    return { ok: false, error: errorMessage(error) };
  }
}

function KhoPage() {
  const iframeRef = useRef<HTMLIFrameElement>(null);
  const cloudReadyRef = useRef(false);
  const [frameHtml, setFrameHtml] = useState<string | null>(null);
  const [frameError, setFrameError] = useState("");
  const [warehouseError, setWarehouseError] = useState("");
  const [isOnline, setIsOnline] = useState(true);

  useEffect(() => {
    let active = true;
    fetch("/kho-app.html", { cache: "no-store" })
      .then((response) => {
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        return response.text();
      })
      .then((source) => {
        if (active) {
          setFrameError("");
          setFrameHtml(wrapWarehouseHtml(source, `${window.location.origin}/`));
        }
      })
      .catch((error: unknown) => {
        if (active) {
          setFrameError(error instanceof Error ? error.message : "Không thể tải ứng dụng kho.");
        }
      });
    return () => {
      active = false;
    };
  }, []);

  useEffect(() => {
    const updateOnlineState = () => setIsOnline(navigator.onLine);
    updateOnlineState();
    window.addEventListener("online", updateOnlineState);
    window.addEventListener("offline", updateOnlineState);
    return () => {
      window.removeEventListener("online", updateOnlineState);
      window.removeEventListener("offline", updateOnlineState);
    };
  }, []);

  useEffect(() => {
    let active = true;
    let saveQueue: Promise<void> = Promise.resolve();

    const enqueueSave = (save: () => Promise<void>) => {
      const job = saveQueue.then(save);
      saveQueue = job.catch(() => undefined);
      return job;
    };

    const saveDirectlyToSupabase = async (jsonStr: string): Promise<WarehouseSaveResult> => {
      try {
        if (!cloudReadyRef.current) throw new Error("Chưa tải được dữ liệu gốc từ Supabase; bản ghi bị chặn.");
        await enqueueSave(async () => {
          const result = await saveWarehouseJsonToStorage(jsonStr);
          if (!result.ok) throw new Error(result.error);
        });
        if (active) setWarehouseError("");
        return { ok: true };
      } catch (error) {
        const message = errorMessage(error);
        if (active) setWarehouseError(message);
        return { ok: false, error: message };
      }
    };

    const warehouseWindow = window as WarehouseSaveWindow;
    warehouseWindow.__VIETCASA_WAREHOUSE_SAVE__ = saveDirectlyToSupabase;

    const replyToFrame = (target: Window, message: Record<string, unknown>) => {
      try {
        target.postMessage(message, "*");
      } catch (error) {
        setWarehouseError(errorMessage(error));
      }
    };

    const loadFromSupabase = async (
      message: Record<string, unknown>,
      reply: (response: Record<string, unknown>) => void,
    ) => {
      const requestId = typeof message.requestId === "string" ? message.requestId : "";
      try {
        const fallback = await validateIncomingPayload(message);
        let payload: WarehousePayload;
        try {
          payload = await createPayload(await readWarehouseJson());
        } catch (error) {
          if (!isMissingWarehouseObject(error)) throw error;
          payload = await writeAndVerifyWarehouseJson(fallback);
        }
        cloudReadyRef.current = true;
        if (active) setWarehouseError("");
        reply({ type: "warehouse-load-result", requestId, ok: true, ...payload });
      } catch (error) {
        const isStorageError = Boolean(error && typeof error === "object" && "statusCode" in error);
        const messageText = isStorageError
          ? storageFailure("tải dữ liệu kho", error)
          : error instanceof Error ? error.message : storageFailure("tải dữ liệu kho", error);
        cloudReadyRef.current = false;
        if (active) setWarehouseError(messageText);
        reply({ type: "warehouse-load-result", requestId, ok: false, error: messageText });
      }
    };

    const saveToSupabase = (
      message: Record<string, unknown>,
      reply: (response: Record<string, unknown>) => void,
    ) => {
      const requestId = typeof message.requestId === "string" ? message.requestId : "";
      void enqueueSave(async () => {
        try {
          if (!cloudReadyRef.current) throw new Error("Chưa tải được dữ liệu gốc từ Supabase; bản ghi bị chặn.");
          const payload = await validateIncomingPayload(message);
          const savedPayload = await writeAndVerifyWarehouseJson(payload);
          if (active) setWarehouseError("");
          reply({
            type: "warehouse-save-result",
            requestId,
            ok: true,
            byteLength: savedPayload.byteLength,
            sha256: savedPayload.sha256,
          });
        } catch (error) {
          const messageText = errorMessage(error);
          if (active) setWarehouseError(messageText);
          reply({ type: "warehouse-save-result", requestId, ok: false, error: messageText });
        }
      });
    };

    const onMessage = (event: MessageEvent) => {
      const frameWindow = iframeRef.current?.contentWindow;
      if (!frameWindow || event.source !== frameWindow) return;
      if (!event.data || typeof event.data !== "object") return;
      const message = event.data as Record<string, unknown>;
      if (message.type === "warehouse-sync-status") {
        if (message.status === "error") {
          setWarehouseError(typeof message.detail === "string" ? message.detail : "Lỗi lưu dữ liệu kho lên Supabase.");
        } else if (message.status === "ok") {
          setWarehouseError("");
        }
      } else if (message.type === "warehouse-load-request") {
        if (typeof message.requestId !== "string" || !message.requestId) return;
        const reply = (response: Record<string, unknown>) => replyToFrame(frameWindow, response);
        reply({
          type: "warehouse-request-ack",
          requestId: message.requestId,
          requestType: message.type,
          ok: true,
        });
        void loadFromSupabase(message, reply);
      } else if (message.type === "warehouse-save-request") {
        if (typeof message.requestId !== "string" || !message.requestId) return;
        const reply = (response: Record<string, unknown>) => replyToFrame(frameWindow, response);
        reply({
          type: "warehouse-request-ack",
          requestId: message.requestId,
          requestType: message.type,
          ok: true,
        });
        saveToSupabase(message, reply);
      }
    };

    window.addEventListener("message", onMessage);
    return () => {
      active = false;
      if (warehouseWindow.__VIETCASA_WAREHOUSE_SAVE__ === saveDirectlyToSupabase) {
        delete warehouseWindow.__VIETCASA_WAREHOUSE_SAVE__;
      }
      window.removeEventListener("message", onMessage);
    };
  }, []);

  return (
    <div className="flex h-screen flex-col">
      <TopBar />
      {(!isOnline || warehouseError) && (
        <div
          role="alert"
          className="z-20 shrink-0 bg-red-700 px-4 py-3 text-center text-sm font-bold text-white shadow-md sm:text-base"
        >
          {warehouseError || OFFLINE_BANNER_MESSAGE}
        </div>
      )}
      <div className="relative min-h-0 flex-1">
        <iframe
          ref={iframeRef}
          srcDoc={frameHtml ?? ""}
          title="Quản lý kho"
          className="h-full w-full border-0"
        />
        {!frameHtml && frameError && (
          <div className="grid h-full place-items-center text-sm text-muted-foreground">
            {frameError}
          </div>
        )}
      </div>
    </div>
  );
}
