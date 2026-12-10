import { useState, useEffect, useRef, ChangeEvent } from "react";
import {
  HardDrive,
  Upload,
  Download,
  Trash2,
  Loader2,
  FileText,
  ShieldCheck,
  Server,
  CheckCircle2,
  ExternalLink,
  AlertCircle,
  X,
  Folder,
  FolderPlus,
  RefreshCw,
  ArrowLeft,
  Lock,
  Unlock,
  Globe
} from "lucide-react";
import {
  collection,
  query,
  where,
  onSnapshot,
  doc,
  setDoc,
  deleteDoc,
  serverTimestamp
} from "firebase/firestore";
import { db } from "../lib/firebase";
import { useAuth } from "../contexts/AuthContext";
import { useCrypto } from "../contexts/CryptoContext";
import { CryptoEngine } from "../services/CryptoEngine";

export interface DocumentMeta {
  id: string;
  ownerId: string;
  sharedWith: string[];
  folderId: string;
  mimeType: string;
  storageProvider?: "r2" | "webdav" | "telegram" | "lark";
  isEncrypted?: boolean;
  plainTitle?: string;
  storagePath: string; // R2 Object Key or WebDAV Path
  r2Bucket?: string;
  r2Url?: string;
  fileSize?: number;
  encryptedTitle?: {
    ciphertext: string;
    iv: string;
    tag: string;
  };
  createdAt: any;
  updatedAt: any;
}

interface WebDAVItem {
  path: string;
  basename: string;
  type: "file" | "directory";
  size: number;
  lastmod?: string;
  mime?: string;
  isEncrypted?: boolean;
}

interface WebDAVStatus {
  configured: boolean;
  connected: boolean;
  host?: string;
  basePath?: string;
  isBitrix24?: boolean;
  error?: string;
}

type ProviderChoice = "r2" | "webdav";
type ViewFilter = "all" | "r2" | "webdav" | "webdav_live";

function uint8ArrayToBase64(bytes: Uint8Array): string {
  let binary = "";
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const chunk = bytes.subarray(i, i + chunkSize);
    binary += String.fromCharCode.apply(null, Array.from(chunk));
  }
  return btoa(binary);
}

function sanitizeFilename(name: string): string {
  return name.replace(/[\\/:*?"<>|\0]/g, "_").trim() || "file";
}

export default function CloudDrive() {
  const { user } = useAuth();
  const { masterKey } = useCrypto();

  const [documents, setDocuments] = useState<{ meta: DocumentMeta; decryptedTitle: string }[]>([]);
  const [uploadProvider, setUploadProvider] = useState<ProviderChoice>("r2");
  const [webdavEncrypt, setWebdavEncrypt] = useState<boolean>(true);
  const [viewFilter, setViewFilter] = useState<ViewFilter>("all");
  const [selectedFolder, setSelectedFolder] = useState<string | null>(null);

  const [isUploading, setIsUploading] = useState(false);
  const [uploadStatus, setUploadStatus] = useState<string | null>(null);
  const [downloadingId, setDownloadingId] = useState<string | null>(null);
  const [downloadStatus, setDownloadStatus] = useState<string | null>(null);
  const [deletingId, setDeletingId] = useState<string | null>(null);

  const [notification, setNotification] = useState<{
    type: "error" | "info" | "success";
    title?: string;
    message: string;
    docIdToDelete?: string;
  } | null>(null);

  const [confirmDeleteDoc, setConfirmDeleteDoc] = useState<{
    meta: DocumentMeta;
    decryptedTitle: string;
  } | null>(null);

  const [confirmDeleteWebdavItem, setConfirmDeleteWebdavItem] = useState<WebDAVItem | null>(null);

  const [r2Status, setR2Status] = useState<{
    configured: boolean;
    bucket?: string;
    accountId?: string;
    publicDevUrl?: string;
    customDomain?: string;
  } | null>(null);

  const [webdavStatus, setWebdavStatus] = useState<WebDAVStatus | null>(null);
  const [webdavPath, setWebdavPath] = useState<string>("/");
  const [webdavItems, setWebdavItems] = useState<WebDAVItem[]>([]);
  const [loadingWebdavList, setLoadingWebdavList] = useState(false);
  const [showNewFolderInput, setShowNewFolderInput] = useState(false);
  const [newFolderName, setNewFolderName] = useState("");
  const [creatingFolder, setCreatingFolder] = useState(false);

  const fileInputRef = useRef<HTMLInputElement>(null);

  // Check R2 and WebDAV backend status on mount
  useEffect(() => {
    async function checkStorageStatuses() {
      try {
        const [r2Res, wdRes] = await Promise.allSettled([
          fetch("/api/r2/status"),
          fetch("/api/webdav/status")
        ]);

        if (r2Res.status === "fulfilled" && r2Res.value.ok) {
          setR2Status(await r2Res.value.json());
        }
        if (wdRes.status === "fulfilled" && wdRes.value.ok) {
          setWebdavStatus(await wdRes.value.json());
        }
      } catch (err) {
        console.warn("Failed to check storage statuses:", err);
      }
    }
    checkStorageStatuses();
  }, []);

  // Load live WebDAV directory when switching to Live Explorer or changing path
  const fetchWebdavDirectory = async (pathToLoad: string = webdavPath) => {
    setLoadingWebdavList(true);
    try {
      const res = await fetch(`/api/webdav/list?path=${encodeURIComponent(pathToLoad)}`);
      const contentType = res.headers.get("content-type") || "";
      if (!res.ok) {
        const errData = contentType.includes("application/json") ? await res.json() : null;
        throw new Error(errData?.message || `Ralat pelayan WebDAV (HTTP ${res.status})`);
      }
      const data = await res.json();
      setWebdavItems(data.items || []);
      setWebdavPath(data.currentPath || pathToLoad);
    } catch (err: any) {
      setNotification({
        type: "error",
        title: "Ralat Membaca Direktori WebDAV",
        message: err.message || "Gagal menyenaraikan fail daripada pelayan WebDAV."
      });
    } finally {
      setLoadingWebdavList(false);
    }
  };

  useEffect(() => {
    if (viewFilter === "webdav_live" && webdavStatus?.configured && webdavStatus?.connected) {
      fetchWebdavDirectory(webdavPath);
    }
  }, [viewFilter, webdavStatus?.connected]);

  // Listen to Firestore documents for the current user
  useEffect(() => {
    if (!user || !masterKey) return;

    const q = query(
      collection(db, "documents"),
      where("ownerId", "==", user.uid)
    );

    const unsubscribe = onSnapshot(q, async (snapshot) => {
      const docPromises = snapshot.docs.map(async (docSnap) => {
        const data = docSnap.data() as Omit<DocumentMeta, "id">;
        const meta: DocumentMeta = {
          ...data,
          id: docSnap.id
        };

        let decryptedTitle = meta.plainTitle || "Encrypted File";
        if (meta.isEncrypted !== false && meta.encryptedTitle) {
          try {
            const titleBytes = await CryptoEngine.decryptPayload(meta.encryptedTitle, masterKey);
            decryptedTitle = new TextDecoder().decode(titleBytes);
          } catch {
            decryptedTitle = meta.plainTitle || "Encrypted File";
          }
        }

        return { meta, decryptedTitle };
      });

      const resolved = await Promise.all(docPromises);
      resolved.sort((a, b) => {
        const tA = a.meta.createdAt?.toMillis?.() || a.meta.createdAt?.seconds * 1000 || 0;
        const tB = b.meta.createdAt?.toMillis?.() || b.meta.createdAt?.seconds * 1000 || 0;
        return tB - tA;
      });
      setDocuments(resolved);
    });

    return () => unsubscribe();
  }, [user, masterKey]);

  // Handle Upload to either Cloudflare R2 or WebDAV (E2EE or Raw)
  const handleFileUpload = async (e: ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file || !user || !masterKey) return;

    if (uploadProvider === "webdav" && !webdavStatus?.configured) {
      setNotification({
        type: "error",
        title: "WebDAV Belum Dikonfigurasi",
        message: "Sila tetapkan pemboleh ubah persekitaran WEBDAV_URL, WEBDAV_USER, dan WEBDAV_PASS pada pelayan terlebih dahulu."
      });
      if (fileInputRef.current) fileInputRef.current.value = "";
      return;
    }

    setIsUploading(true);
    setNotification(null);

    try {
      const buffer = await file.arrayBuffer();
      const rawBytes = new Uint8Array(buffer);
      const docId = crypto.randomUUID();
      const targetFolder = selectedFolder || "root";

      if (uploadProvider === "r2") {
        setUploadStatus("Mengenripsi fail secara tempatan (AES-256-GCM)...");
        const encryptedFile = await CryptoEngine.encryptPayload(rawBytes, masterKey);
        const titleBytes = new TextEncoder().encode(file.name);
        const encryptedTitle = await CryptoEngine.encryptPayload(titleBytes, masterKey);

        const objectKey = `${docId}.enc`;
        const payloadBytes = new TextEncoder().encode(JSON.stringify(encryptedFile));
        const base64Data = uint8ArrayToBase64(payloadBytes);

        setUploadStatus("Memuat naik fail disulitkan ke Cloudflare R2...");
        const uploadRes = await fetch("/api/r2/upload", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            key: objectKey,
            base64Data,
            contentType: "application/octet-stream"
          })
        });

        if (!uploadRes.ok) {
          throw new Error(await extractErrorMessage(uploadRes, "/api/r2/upload"));
        }

        const uploadData = await uploadRes.json();
        const publicUrl =
          uploadData.publicUrl ||
          `https://pub-bceec50286f2449da6fb6c9737572025.r2.dev/${objectKey}`;

        setUploadStatus("Menyimpan metadata ke pangkalan data selamat...");
        await setDoc(doc(db, "documents", docId), {
          ownerId: user.uid,
          sharedWith: [],
          folderId: targetFolder,
          mimeType: file.type || "application/octet-stream",
          storageProvider: "r2",
          isEncrypted: true,
          storagePath: objectKey,
          r2Bucket: r2Status?.bucket || "rfnsyhmi-workspace",
          r2Url: publicUrl,
          fileSize: file.size,
          encryptedTitle,
          createdAt: serverTimestamp(),
          updatedAt: serverTimestamp()
        });

        setNotification({
          type: "success",
          message: `Fail "${file.name}" berjaya disulitkan dan dimuat naik ke Cloudflare R2.`
        });
      } else {
        // Upload to WebDAV (Bitrix24 / Server WebDAV)
        const baseDir = viewFilter === "webdav_live" ? webdavPath : "/";
        const normalizedDir = baseDir === "/" ? "" : baseDir.replace(/\/+$/, "");

        if (webdavEncrypt) {
          setUploadStatus("Mengenripsi fail secara tempatan (AES-256-GCM)...");
          const encryptedFile = await CryptoEngine.encryptPayload(rawBytes, masterKey);
          const titleBytes = new TextEncoder().encode(file.name);
          const encryptedTitle = await CryptoEngine.encryptPayload(titleBytes, masterKey);

          const remotePath = `${normalizedDir}/${docId}.enc`;
          const payloadBytes = new TextEncoder().encode(JSON.stringify(encryptedFile));
          const base64Data = uint8ArrayToBase64(payloadBytes);

          setUploadStatus("Memuat naik fail E2EE ke pelayan WebDAV...");
          const uploadRes = await fetch("/api/webdav/upload", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              path: remotePath,
              base64Data,
              contentType: "application/octet-stream"
            })
          });

          if (!uploadRes.ok) {
            throw new Error(await extractErrorMessage(uploadRes, "/api/webdav/upload"));
          }

          setUploadStatus("Menyimpan metadata bilik kebal ke Firestore...");
          await setDoc(doc(db, "documents", docId), {
            ownerId: user.uid,
            sharedWith: [],
            folderId: targetFolder,
            mimeType: file.type || "application/octet-stream",
            storageProvider: "webdav",
            isEncrypted: true,
            storagePath: remotePath,
            fileSize: file.size,
            encryptedTitle,
            createdAt: serverTimestamp(),
            updatedAt: serverTimestamp()
          });

          setNotification({
            type: "success",
            message: `Fail "${file.name}" berjaya disulitkan (E2EE) dan dimuat naik ke WebDAV.`
          });
        } else {
          // Raw unencrypted upload directly to WebDAV
          const safeName = sanitizeFilename(file.name);
          const remotePath = `${normalizedDir}/${safeName}`;
          const base64Data = uint8ArrayToBase64(rawBytes);

          setUploadStatus("Memuat naik fail asal (Raw) ke pelayan WebDAV...");
          const uploadRes = await fetch("/api/webdav/upload", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              path: remotePath,
              base64Data,
              contentType: file.type || "application/octet-stream"
            })
          });

          if (!uploadRes.ok) {
            throw new Error(await extractErrorMessage(uploadRes, "/api/webdav/upload"));
          }

          setUploadStatus("Merekodkan fail ke senarai Cloud Drive...");
          await setDoc(doc(db, "documents", docId), {
            ownerId: user.uid,
            sharedWith: [],
            folderId: targetFolder,
            mimeType: file.type || "application/octet-stream",
            storageProvider: "webdav",
            isEncrypted: false,
            plainTitle: file.name,
            storagePath: remotePath,
            fileSize: file.size,
            createdAt: serverTimestamp(),
            updatedAt: serverTimestamp()
          });

          setNotification({
            type: "success",
            message: `Fail asal "${file.name}" berjaya dimuat naik ke WebDAV (${remotePath}).`
          });
        }

        if (viewFilter === "webdav_live") {
          fetchWebdavDirectory(webdavPath);
        }
      }
    } catch (error: any) {
      console.error("File upload failed:", error);
      setNotification({
        type: "error",
        title: "Muat Naik Gagal",
        message: `Gagal memuat naik atau memproses fail: ${error.message || error}`
      });
    } finally {
      setIsUploading(false);
      setUploadStatus(null);
      if (fileInputRef.current) fileInputRef.current.value = "";
    }
  };

  async function extractErrorMessage(res: Response, endpoint: string): Promise<string> {
    let errMsg = `Ralat pelayan (HTTP ${res.status})`;
    try {
      const contentType = res.headers.get("content-type") || "";
      if (contentType.includes("application/json")) {
        const errData = await res.json();
        errMsg = errData.message || errData.error || errMsg;
      } else {
        const rawText = await res.text();
        if (res.status === 404) {
          errMsg = `Laluan '${endpoint}' tidak ditemui (404).`;
        } else if (res.status === 413) {
          errMsg = "Saiz fail terlalu besar untuk had pelayan (HTTP 413: Payload Too Large).";
        } else if (rawText) {
          errMsg = rawText.slice(0, 160);
        }
      }
    } catch {
      // ignore
    }
    return errMsg;
  }

  // Download (and decrypt if encrypted) from R2 or WebDAV
  const handleDownloadDocument = async (docItem: { meta: DocumentMeta; decryptedTitle: string }) => {
    if (!masterKey) return;
    setDownloadingId(docItem.meta.id);
    const isWebDAV = docItem.meta.storageProvider === "webdav";
    const isEncrypted = docItem.meta.isEncrypted !== false;

    setDownloadStatus(isWebDAV ? "Mengambil data dari WebDAV..." : "Mengambil data dari Cloudflare R2...");
    setNotification(null);

    try {
      const objectKey = docItem.meta.storagePath || `${docItem.meta.id}.enc`;
      const downloadUrl = isWebDAV
        ? `/api/webdav/download?path=${encodeURIComponent(objectKey)}`
        : `/api/r2/download/${encodeURIComponent(objectKey)}`;

      const res = await fetch(downloadUrl);
      if (!res.ok) {
        const contentType = res.headers.get("content-type") || "";
        if (contentType.includes("application/json")) {
          const errJson = await res.json();
          if (errJson.error === "NoSuchKey" || res.status === 404) {
            setNotification({
              type: "error",
              title: `Fail Tidak Dijumpai dalam ${isWebDAV ? "WebDAV" : "Storan R2"}`,
              message: `Fail "${docItem.decryptedTitle}" (${objectKey}) tidak wujud pada pelayan storan.`,
              docIdToDelete: docItem.meta.id
            });
            return;
          }
          throw new Error(errJson.message || `HTTP ${res.status}`);
        }
        throw new Error(await extractErrorMessage(res, downloadUrl));
      }

      const blob = await res.blob();

      if (isEncrypted) {
        setDownloadStatus("Mendekripsi fail dengan AES-256-GCM...");
        const text = await blob.text();
        let encryptedFile: any;
        try {
          encryptedFile = JSON.parse(text);
        } catch {
          throw new Error("Kandungan fail yang dimuat turun bukan format enkripsi yang sah.");
        }

        const decryptedBytes = await CryptoEngine.decryptPayload(encryptedFile, masterKey);
        const outBlob = new Blob([decryptedBytes], { type: docItem.meta.mimeType });
        triggerBrowserDownload(outBlob, docItem.decryptedTitle);
        setNotification({
          type: "success",
          message: `Fail "${docItem.decryptedTitle}" berjaya dimuat turun dan didekripsi!`
        });
      } else {
        triggerBrowserDownload(blob, docItem.decryptedTitle);
        setNotification({
          type: "success",
          message: `Fail "${docItem.decryptedTitle}" berjaya dimuat turun daripada WebDAV.`
        });
      }
    } catch (error: any) {
      console.warn("Failed to download:", error.message || error);
      setNotification({
        type: "error",
        title: "Ralat Muat Turun",
        message: `Gagal memuat turun fail: ${error.message || error}`
      });
    } finally {
      setDownloadingId(null);
      setDownloadStatus(null);
    }
  };

  // Download directly from Live WebDAV Explorer
  const handleDownloadLiveWebdav = async (item: WebDAVItem) => {
    setDownloadingId(item.path);
    setDownloadStatus("Memuat turun dari WebDAV...");
    setNotification(null);

    try {
      const downloadUrl = `/api/webdav/download?path=${encodeURIComponent(item.path)}`;
      const res = await fetch(downloadUrl);
      if (!res.ok) {
        throw new Error(await extractErrorMessage(res, downloadUrl));
      }

      const blob = await res.blob();
      if (item.isEncrypted && masterKey) {
        try {
          const text = await blob.text();
          const parsed = JSON.parse(text);
          if (parsed && parsed.ciphertext && parsed.iv && parsed.tag) {
            setDownloadStatus("Mendekripsi fail .enc dengan AES-256-GCM...");
            const decryptedBytes = await CryptoEngine.decryptPayload(parsed, masterKey);
            const cleanName = item.basename.replace(/\.enc$/i, "") || "decrypted-file";
            triggerBrowserDownload(new Blob([decryptedBytes]), cleanName);
            setNotification({
              type: "success",
              message: `Fail tersulit "${item.basename}" berjaya didekripsi dan dimuat turun!`
            });
            return;
          }
        } catch {
          // Fall back to downloading raw blob if not valid E2EE payload
        }
      }

      triggerBrowserDownload(blob, item.basename);
      setNotification({
        type: "success",
        message: `Fail "${item.basename}" berjaya dimuat turun daripada WebDAV.`
      });
    } catch (error: any) {
      setNotification({
        type: "error",
        title: "Ralat Muat Turun WebDAV",
        message: error.message || "Gagal memuat turun fail daripada pelayan WebDAV."
      });
    } finally {
      setDownloadingId(null);
      setDownloadStatus(null);
    }
  };

  function triggerBrowserDownload(blob: Blob, filename: string) {
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    setTimeout(() => URL.revokeObjectURL(url), 10000);
  }

  // Delete file from R2 or WebDAV + Firestore
  const executeDelete = async (docItem: { meta: DocumentMeta; decryptedTitle: string }) => {
    setConfirmDeleteDoc(null);
    setDeletingId(docItem.meta.id);
    try {
      const objectKey = docItem.meta.storagePath || `${docItem.meta.id}.enc`;
      const isWebDAV = docItem.meta.storageProvider === "webdav";

      try {
        if (isWebDAV) {
          await fetch(`/api/webdav/file?path=${encodeURIComponent(objectKey)}`, {
            method: "DELETE"
          });
        } else {
          await fetch(`/api/r2/files/${encodeURIComponent(objectKey)}`, {
            method: "DELETE"
          });
        }
      } catch (storageErr) {
        console.warn("Storage delete warning:", storageErr);
      }

      await deleteDoc(doc(db, "documents", docItem.meta.id));

      setNotification({
        type: "success",
        message: `Rekod "${docItem.decryptedTitle}" berjaya dipadam.`
      });
    } catch (error: any) {
      setNotification({
        type: "error",
        title: "Ralat Pemadaman",
        message: `Gagal memadam rekod fail: ${error.message || error}`
      });
    } finally {
      setDeletingId(null);
    }
  };

  // Delete file directly from Live WebDAV Explorer
  const executeDeleteWebdavItem = async (item: WebDAVItem) => {
    setConfirmDeleteWebdavItem(null);
    setDeletingId(item.path);
    try {
      const res = await fetch(`/api/webdav/file?path=${encodeURIComponent(item.path)}`, {
        method: "DELETE"
      });
      if (!res.ok) {
        throw new Error(await extractErrorMessage(res, "/api/webdav/file"));
      }
      setNotification({
        type: "success",
        message: `"${item.basename}" berjaya dipadam daripada pelayan WebDAV.`
      });
      fetchWebdavDirectory(webdavPath);
    } catch (error: any) {
      setNotification({
        type: "error",
        title: "Ralat Pemadaman WebDAV",
        message: error.message || "Gagal memadam item WebDAV."
      });
    } finally {
      setDeletingId(null);
    }
  };

  // Create new folder in Live WebDAV Explorer
  const handleCreateWebdavFolder = async (e: React.FormEvent) => {
    e.preventDefault();
    const cleaned = sanitizeFilename(newFolderName);
    if (!cleaned) return;

    setCreatingFolder(true);
    try {
      const base = webdavPath === "/" ? "" : webdavPath.replace(/\/+$/, "");
      const target = `${base}/${cleaned}`;
      const res = await fetch("/api/webdav/mkdir", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ path: target })
      });
      if (!res.ok) {
        throw new Error(await extractErrorMessage(res, "/api/webdav/mkdir"));
      }
      setNewFolderName("");
      setShowNewFolderInput(false);
      fetchWebdavDirectory(webdavPath);
    } catch (err: any) {
      setNotification({
        type: "error",
        title: "Gagal Mencipta Folder",
        message: err.message || "Ralat semasa mencipta folder pada WebDAV."
      });
    } finally {
      setCreatingFolder(false);
    }
  };

  const navigateWebdavUp = () => {
    if (webdavPath === "/" || !webdavPath) return;
    const parts = webdavPath.split("/").filter(Boolean);
    parts.pop();
    const parent = parts.length > 0 ? `/${parts.join("/")}` : "/";
    fetchWebdavDirectory(parent);
  };

  const formatFileSize = (bytes?: number) => {
    if (!bytes) return "";
    const k = 1024;
    const sizes = ["B", "KB", "MB", "GB"];
    const i = Math.floor(Math.log(bytes) / Math.log(k));
    return `${parseFloat((bytes / Math.pow(k, i)).toFixed(1))} ${sizes[i]}`;
  };

  const filteredDocuments = documents.filter((item) => {
    if (viewFilter === "r2" && item.meta.storageProvider === "webdav") return false;
    if (viewFilter === "webdav" && item.meta.storageProvider !== "webdav") return false;
    if (selectedFolder && item.meta.folderId !== selectedFolder) return false;
    return true;
  });

  return (
    <div className="flex h-full flex-col p-6 sm:p-8 bg-slate-50 overflow-y-auto">
      {/* Header & Upload Target Bar */}
      <div className="mb-6 flex flex-wrap items-start justify-between gap-4">
        <div>
          <h1 className="text-2xl font-bold text-slate-900 flex items-center gap-3">
            <HardDrive className="h-6 w-6 text-sky-600" />
            Cloud Drive Vault
          </h1>
          <p className="text-sm text-slate-500 mt-1">
            Storan Dwi-Enjin: Cloudflare R2 &amp; WebDAV (Bitrix24 Drive)
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2.5">
          {/* Provider Selector */}
          <div className="inline-flex rounded-lg border border-slate-200 bg-white p-1 shadow-xs">
            <button
              type="button"
              onClick={() => setUploadProvider("r2")}
              className={`px-3 py-1.5 rounded-md text-xs font-semibold transition-colors ${
                uploadProvider === "r2"
                  ? "bg-slate-900 text-white"
                  : "text-slate-600 hover:text-slate-900"
              }`}
            >
              Cloudflare R2
            </button>
            <button
              type="button"
              onClick={() => setUploadProvider("webdav")}
              className={`px-3 py-1.5 rounded-md text-xs font-semibold transition-colors ${
                uploadProvider === "webdav"
                  ? "bg-indigo-600 text-white"
                  : "text-slate-600 hover:text-slate-900"
              }`}
            >
              WebDAV {webdavStatus?.isBitrix24 ? "(Bitrix24)" : ""}
            </button>
          </div>

          {/* Encryption Toggle when WebDAV is active */}
          {uploadProvider === "webdav" && (
            <div className="inline-flex rounded-lg border border-slate-200 bg-white p-1 shadow-xs">
              <button
                type="button"
                onClick={() => setWebdavEncrypt(true)}
                className={`inline-flex items-center gap-1 px-2.5 py-1.5 rounded-md text-xs font-semibold transition-colors ${
                  webdavEncrypt
                    ? "bg-emerald-600 text-white"
                    : "text-slate-600 hover:text-slate-900"
                }`}
                title="Sulitkan fail dengan AES-256-GCM sebelum dimuat naik"
              >
                <Lock className="h-3 w-3" />
                E2EE
              </button>
              <button
                type="button"
                onClick={() => setWebdavEncrypt(false)}
                className={`inline-flex items-center gap-1 px-2.5 py-1.5 rounded-md text-xs font-semibold transition-colors ${
                  !webdavEncrypt
                    ? "bg-amber-600 text-white"
                    : "text-slate-600 hover:text-slate-900"
                }`}
                title="Muat naik fail asal supaya boleh dibuka terus di Bitrix24 / aplikasi WebDAV lain"
              >
                <Unlock className="h-3 w-3" />
                Fail Asal
              </button>
            </div>
          )}

          <input
            type="file"
            ref={fileInputRef}
            onChange={handleFileUpload}
            className="hidden"
          />
          <button
            onClick={() => fileInputRef.current?.click()}
            disabled={isUploading}
            className={`flex items-center gap-2 rounded-lg px-4 py-2 text-sm font-semibold text-white shadow-sm disabled:opacity-60 disabled:cursor-not-allowed transition-all ${
              uploadProvider === "webdav"
                ? "bg-indigo-600 hover:bg-indigo-500"
                : "bg-sky-600 hover:bg-sky-500"
            }`}
          >
            {isUploading ? (
              <>
                <Loader2 className="h-4 w-4 animate-spin" />
                {uploadStatus || "Memuat Naik..."}
              </>
            ) : (
              <>
                <Upload className="h-4 w-4" />
                Muat Naik ke {uploadProvider === "webdav" ? "WebDAV" : "Cloudflare R2"}
              </>
            )}
          </button>
        </div>
      </div>

      {/* Notification Banner */}
      {notification && (
        <div
          className={`mb-6 rounded-xl border p-4 shadow-sm flex items-start justify-between gap-3 ${
            notification.type === "error"
              ? "bg-rose-50 border-rose-200 text-rose-900"
              : notification.type === "success"
              ? "bg-emerald-50 border-emerald-200 text-emerald-900"
              : "bg-sky-50 border-sky-200 text-sky-900"
          }`}
        >
          <div className="flex items-start gap-3">
            <AlertCircle
              className={`h-5 w-5 shrink-0 mt-0.5 ${
                notification.type === "error"
                  ? "text-rose-600"
                  : notification.type === "success"
                  ? "text-emerald-600"
                  : "text-sky-600"
              }`}
            />
            <div>
              {notification.title && <h4 className="text-sm font-bold mb-1">{notification.title}</h4>}
              <p className="text-xs leading-relaxed opacity-90">{notification.message}</p>
              {notification.docIdToDelete && (
                <div className="mt-2.5 flex items-center gap-2">
                  <button
                    onClick={async () => {
                      const docId = notification.docIdToDelete!;
                      try {
                        await deleteDoc(doc(db, "documents", docId));
                        setNotification({
                          type: "info",
                          message: "Rekod metadata fail telah dipadam daripada senarai."
                        });
                      } catch (err: any) {
                        setNotification({
                          type: "error",
                          message: `Gagal memadam metadata: ${err.message}`
                        });
                      }
                    }}
                    className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-semibold bg-rose-600 text-white hover:bg-rose-700 shadow-xs transition-colors"
                  >
                    <Trash2 className="h-3.5 w-3.5" /> Padam Rekod Lapuk Ini
                  </button>
                </div>
              )}
            </div>
          </div>
          <button
            onClick={() => setNotification(null)}
            className="p-1 rounded-lg hover:bg-black/5 text-slate-500 hover:text-slate-800 transition-colors"
          >
            <X className="h-4 w-4" />
          </button>
        </div>
      )}

      {/* Dual Storage Status Cards */}
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-4 mb-6">
        {/* Cloudflare R2 Status Card */}
        <div className="bg-white rounded-xl border border-slate-200 p-4 shadow-xs">
          <div className="flex items-start gap-3.5">
            <div className="h-10 w-10 rounded-xl bg-orange-50 border border-orange-100 flex items-center justify-center text-orange-600 shrink-0">
              <Server className="h-5 w-5" />
            </div>
            <div className="min-w-0 flex-1">
              <div className="flex items-center justify-between gap-2 flex-wrap">
                <h3 className="text-sm font-bold text-slate-900">Cloudflare R2 Storage</h3>
                <span className="text-[11px] font-semibold text-emerald-700 flex items-center gap-1">
                  <span className="h-1.5 w-1.5 rounded-full bg-emerald-500" />
                  Connected · E2EE
                </span>
              </div>
              <p className="text-xs text-slate-500 mt-1">
                Bucket: <code className="font-mono text-slate-700">{r2Status?.bucket || "rfnsyhmi-workspace"}</code>
              </p>
              <div className="mt-1.5 flex items-center gap-3 text-[11px] text-slate-500 flex-wrap">
                <a
                  href="https://rfnsyhmi.dpdns.org"
                  target="_blank"
                  rel="noreferrer"
                  className="text-sky-600 hover:underline inline-flex items-center gap-0.5"
                >
                  rfnsyhmi.dpdns.org <ExternalLink className="h-2.5 w-2.5" />
                </a>
                <span className="font-mono truncate">AES-256-GCM Zero-Knowledge</span>
              </div>
            </div>
          </div>
        </div>

        {/* WebDAV (Bitrix24 / Server) Status Card */}
        <div className="bg-white rounded-xl border border-slate-200 p-4 shadow-xs">
          <div className="flex items-start gap-3.5">
            <div className="h-10 w-10 rounded-xl bg-indigo-50 border border-indigo-100 flex items-center justify-center text-indigo-600 shrink-0">
              <Globe className="h-5 w-5" />
            </div>
            <div className="min-w-0 flex-1">
              <div className="flex items-center justify-between gap-2 flex-wrap">
                <h3 className="text-sm font-bold text-slate-900">
                  WebDAV Storage {webdavStatus?.isBitrix24 ? "(Bitrix24 Drive)" : ""}
                </h3>
                {webdavStatus?.configured ? (
                  webdavStatus.connected ? (
                    <span className="text-[11px] font-semibold text-emerald-700 flex items-center gap-1">
                      <span className="h-1.5 w-1.5 rounded-full bg-emerald-500" />
                      Connected
                    </span>
                  ) : (
                    <span className="text-[11px] font-semibold text-rose-600 flex items-center gap-1">
                      <span className="h-1.5 w-1.5 rounded-full bg-rose-500" />
                      Ralat Sambungan
                    </span>
                  )
                ) : (
                  <span className="text-[11px] font-semibold text-amber-700 flex items-center gap-1">
                    <span className="h-1.5 w-1.5 rounded-full bg-amber-500" />
                    Belum Dikonfigurasi
                  </span>
                )}
              </div>

              {webdavStatus?.configured ? (
                <>
                  <p className="text-xs text-slate-500 mt-1 truncate">
                    Hos: <code className="font-mono text-slate-700">{webdavStatus.host}</code>
                  </p>
                  {webdavStatus.error ? (
                    <p className="text-[11px] text-rose-600 mt-1 leading-snug">{webdavStatus.error}</p>
                  ) : (
                    <p className="text-[11px] text-slate-500 mt-1">
                      Menyokong muat naik <strong>E2EE</strong> &amp; <strong>Fail Asal (Raw)</strong>.
                    </p>
                  )}
                </>
              ) : (
                <p className="text-xs text-slate-500 mt-1 leading-relaxed">
                  Tetapkan <code className="font-mono text-slate-700">WEBDAV_URL</code>,{" "}
                  <code className="font-mono text-slate-700">WEBDAV_USER</code>, dan{" "}
                  <code className="font-mono text-slate-700">WEBDAV_PASS</code> dalam pemboleh ubah persekitaran pelayan (rujuk halaman Settings untuk panduan Bitrix24).
                </p>
              )}
            </div>
          </div>
        </div>
      </div>

      {/* Quick Folder Categories */}
      <div className="grid grid-cols-2 gap-3 sm:grid-cols-4 mb-6">
        {["Projects", "Areas", "Resources", "Archive"].map((folder) => {
          const isActive = selectedFolder === folder;
          return (
            <button
              key={folder}
              type="button"
              onClick={() => setSelectedFolder(isActive ? null : folder)}
              className={`group flex items-center gap-3 rounded-xl border p-3.5 text-left transition-all ${
                isActive
                  ? "border-sky-500 bg-sky-50/70 shadow-xs"
                  : "border-slate-200 bg-white hover:border-slate-300"
              }`}
            >
              <div
                className={`h-9 w-9 rounded-lg flex items-center justify-center shrink-0 ${
                  isActive ? "bg-sky-600 text-white" : "bg-sky-50 text-sky-600"
                }`}
              >
                <Folder className="h-4 w-4" />
              </div>
              <div className="min-w-0">
                <h3 className="text-sm font-semibold text-slate-900 truncate">{folder}</h3>
                <p className="text-[11px] text-slate-500">
                  {isActive ? "Penapis Aktif" : "Kategori Folder"}
                </p>
              </div>
            </button>
          );
        })}
      </div>

      {/* Main Content Card: Filter Tabs + Documents or Live WebDAV Browser */}
      <div className="flex-1 bg-white rounded-xl border border-slate-200 shadow-xs p-6">
        {/* Filter Navigation Bar */}
        <div className="flex flex-wrap items-center justify-between gap-3 pb-4 mb-4 border-b border-slate-100">
          <div className="flex flex-wrap items-center gap-1.5">
            {(
              [
                { id: "all", label: `Semua Fail (${documents.length})` },
                {
                  id: "r2",
                  label: `Cloudflare R2 (${documents.filter((d) => d.meta.storageProvider !== "webdav").length})`
                },
                {
                  id: "webdav",
                  label: `WebDAV Vault (${documents.filter((d) => d.meta.storageProvider === "webdav").length})`
                },
                { id: "webdav_live", label: "Pelayar WebDAV Langsung" }
              ] as { id: ViewFilter; label: string }[]
            ).map((tab) => (
              <button
                key={tab.id}
                type="button"
                onClick={() => setViewFilter(tab.id)}
                className={`px-3 py-1.5 rounded-lg text-xs font-semibold transition-colors ${
                  viewFilter === tab.id
                    ? "bg-slate-900 text-white"
                    : "text-slate-600 hover:bg-slate-100"
                }`}
              >
                {tab.label}
              </button>
            ))}
          </div>

          {selectedFolder && viewFilter !== "webdav_live" && (
            <button
              type="button"
              onClick={() => setSelectedFolder(null)}
              className="text-xs font-semibold text-sky-600 hover:underline"
            >
              Kosongkan Penapis ({selectedFolder})
            </button>
          )}
        </div>

        {/* View 1: Live WebDAV Browser */}
        {viewFilter === "webdav_live" ? (
          <div>
            {!webdavStatus?.configured ? (
              <div className="flex flex-col items-center justify-center py-14 text-center">
                <Globe className="h-10 w-10 text-slate-300 mb-3" />
                <p className="text-sm font-semibold text-slate-700">
                  Pelayan WebDAV Belum Dikonfigurasi
                </p>
                <p className="text-xs text-slate-500 mt-1 max-w-md">
                  Tetapkan <code className="font-mono">WEBDAV_URL</code>,{" "}
                  <code className="font-mono">WEBDAV_USER</code>, dan{" "}
                  <code className="font-mono">WEBDAV_PASS</code> pada pemboleh ubah persekitaran pelayan untuk menyemak imbas Bitrix24 Drive atau pelayan WebDAV anda secara langsung.
                </p>
              </div>
            ) : !webdavStatus.connected ? (
              <div className="flex flex-col items-center justify-center py-14 text-center">
                <AlertCircle className="h-10 w-10 text-rose-400 mb-3" />
                <p className="text-sm font-semibold text-slate-800">Sambungan WebDAV Gagal</p>
                <p className="text-xs text-rose-600 mt-1 max-w-md">{webdavStatus.error}</p>
              </div>
            ) : (
              <>
                {/* WebDAV Toolbar */}
                <div className="flex flex-wrap items-center justify-between gap-3 mb-4 bg-slate-50 p-3 rounded-lg border border-slate-200">
                  <div className="flex items-center gap-2 min-w-0">
                    <button
                      type="button"
                      onClick={navigateWebdavUp}
                      disabled={webdavPath === "/" || loadingWebdavList}
                      className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-md bg-white border border-slate-200 text-xs font-semibold text-slate-700 hover:bg-slate-100 disabled:opacity-40"
                    >
                      <ArrowLeft className="h-3.5 w-3.5" /> Atas
                    </button>
                    <span className="text-xs font-mono text-slate-700 truncate">
                      {webdavPath || "/"}
                    </span>
                  </div>

                  <div className="flex items-center gap-2">
                    <button
                      type="button"
                      onClick={() => setShowNewFolderInput(!showNewFolderInput)}
                      className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-md bg-white border border-slate-200 text-xs font-semibold text-slate-700 hover:bg-slate-100"
                    >
                      <FolderPlus className="h-3.5 w-3.5 text-indigo-600" />
                      Folder Baharu
                    </button>
                    <button
                      type="button"
                      onClick={() => fetchWebdavDirectory(webdavPath)}
                      disabled={loadingWebdavList}
                      className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-md bg-white border border-slate-200 text-xs font-semibold text-slate-700 hover:bg-slate-100"
                    >
                      <RefreshCw className={`h-3.5 w-3.5 ${loadingWebdavList ? "animate-spin" : ""}`} />
                      Segar Semula
                    </button>
                  </div>
                </div>

                {/* Inline New Folder Form */}
                {showNewFolderInput && (
                  <form
                    onSubmit={handleCreateWebdavFolder}
                    className="mb-4 flex items-center gap-2 bg-indigo-50/60 p-3 rounded-lg border border-indigo-200"
                  >
                    <input
                      type="text"
                      value={newFolderName}
                      onChange={(e) => setNewFolderName(e.target.value)}
                      placeholder="Nama folder baharu..."
                      required
                      className="flex-1 rounded-md border border-slate-300 bg-white px-3 py-1.5 text-xs text-slate-900 focus:border-indigo-500 focus:outline-hidden"
                    />
                    <button
                      type="submit"
                      disabled={creatingFolder}
                      className="px-3 py-1.5 rounded-md bg-indigo-600 text-white text-xs font-semibold hover:bg-indigo-500 disabled:opacity-50"
                    >
                      {creatingFolder ? "Mencipta..." : "Cipta"}
                    </button>
                    <button
                      type="button"
                      onClick={() => setShowNewFolderInput(false)}
                      className="px-2.5 py-1.5 rounded-md text-xs font-semibold text-slate-600 hover:bg-slate-200"
                    >
                      Batal
                    </button>
                  </form>
                )}

                {loadingWebdavList ? (
                  <div className="flex items-center justify-center py-14 text-slate-500 text-xs gap-2">
                    <Loader2 className="h-4 w-4 animate-spin text-indigo-600" />
                    Memuatkan kandungan direktori WebDAV...
                  </div>
                ) : webdavItems.length === 0 ? (
                  <div className="flex flex-col items-center justify-center py-14 text-slate-400">
                    <Folder className="h-8 w-8 opacity-40 mb-2" />
                    <p className="text-xs font-medium text-slate-600">Folder ini kosong</p>
                  </div>
                ) : (
                  <ul className="divide-y divide-slate-100">
                    {webdavItems.map((item) => (
                      <li
                        key={item.path}
                        className="py-3 flex flex-wrap sm:flex-nowrap items-center justify-between gap-3 hover:bg-slate-50/80 rounded-lg px-3 -mx-3 transition-colors"
                      >
                        <div
                          className={`flex items-center gap-3 min-w-0 ${
                            item.type === "directory" ? "cursor-pointer" : ""
                          }`}
                          onClick={() => {
                            if (item.type === "directory") {
                              fetchWebdavDirectory(item.path);
                            }
                          }}
                        >
                          <div
                            className={`h-9 w-9 rounded-lg flex items-center justify-center shrink-0 ${
                              item.type === "directory"
                                ? "bg-indigo-50 text-indigo-600"
                                : "bg-slate-100 text-slate-600"
                            }`}
                          >
                            {item.type === "directory" ? (
                              <Folder className="h-4 w-4" />
                            ) : (
                              <FileText className="h-4 w-4" />
                            )}
                          </div>
                          <div className="min-w-0">
                            <h3 className="text-sm font-semibold text-slate-900 truncate">
                              {item.basename}
                            </h3>
                            <div className="flex items-center gap-3 mt-0.5 text-[11px] text-slate-500">
                              <span>{item.type === "directory" ? "Folder" : item.isEncrypted ? "E2EE .enc" : "Fail Asal"}</span>
                              {item.type === "file" && (
                                <span className="font-mono tabular-nums">{formatFileSize(item.size)}</span>
                              )}
                              {item.lastmod && (
                                <span className="font-mono hidden sm:inline">
                                  {new Date(item.lastmod).toLocaleDateString()}
                                </span>
                              )}
                            </div>
                          </div>
                        </div>

                        <div className="flex items-center gap-2 shrink-0">
                          {item.type === "directory" ? (
                            <button
                              type="button"
                              onClick={() => fetchWebdavDirectory(item.path)}
                              className="px-3 py-1.5 rounded-lg border border-slate-200 bg-white text-xs font-semibold text-slate-700 hover:bg-slate-50"
                            >
                              Buka
                            </button>
                          ) : (
                            <button
                              type="button"
                              onClick={() => handleDownloadLiveWebdav(item)}
                              disabled={downloadingId === item.path || deletingId === item.path}
                              className="flex items-center gap-1.5 text-xs font-semibold text-indigo-700 bg-indigo-50 hover:bg-indigo-100 px-3 py-1.5 rounded-lg border border-indigo-200/60 disabled:opacity-50"
                            >
                              {downloadingId === item.path ? (
                                <>
                                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                                  {downloadStatus || "Memuat turun..."}
                                </>
                              ) : (
                                <>
                                  <Download className="h-3.5 w-3.5" />
                                  {item.isEncrypted ? "Dekripsi & Muat Turun" : "Muat Turun"}
                                </>
                              )}
                            </button>
                          )}
                          <button
                            type="button"
                            onClick={() => setConfirmDeleteWebdavItem(item)}
                            disabled={deletingId === item.path}
                            className="flex items-center gap-1.5 text-xs font-semibold text-rose-700 bg-rose-50 hover:bg-rose-100 px-3 py-1.5 rounded-lg border border-rose-200/60 disabled:opacity-50"
                          >
                            {deletingId === item.path ? (
                              <Loader2 className="h-3.5 w-3.5 animate-spin" />
                            ) : (
                              <Trash2 className="h-3.5 w-3.5" />
                            )}
                          </button>
                        </div>
                      </li>
                    ))}
                  </ul>
                )}
              </>
            )}
          </div>
        ) : /* View 2: Unified Firestore Vault Documents List */ filteredDocuments.length === 0 ? (
          <div className="flex flex-col items-center justify-center py-16 text-slate-400">
            <div className="h-12 w-12 rounded-full bg-slate-100 flex items-center justify-center mb-3">
              <FileText className="h-6 w-6 opacity-40 text-slate-600" />
            </div>
            <p className="font-medium text-slate-600">Tiada dokumen dalam paparan ini</p>
            <p className="text-xs text-slate-400 mt-1 max-w-sm text-center">
              Pilih penyedia Cloudflare R2 atau WebDAV di atas dan muat naik fail untuk menyimpannya dengan selamat.
            </p>
          </div>
        ) : (
          <ul className="divide-y divide-slate-100">
            {filteredDocuments.map((docItem) => {
              const isWebDAV = docItem.meta.storageProvider === "webdav";
              const isEncrypted = docItem.meta.isEncrypted !== false;
              return (
                <li
                  key={docItem.meta.id}
                  className="py-3.5 flex flex-wrap sm:flex-nowrap items-center justify-between gap-3 hover:bg-slate-50/80 rounded-lg px-3 -mx-3 transition-colors"
                >
                  <div className="flex items-center gap-3 min-w-0">
                    <div
                      className={`h-9 w-9 rounded-lg flex items-center justify-center shrink-0 ${
                        isWebDAV ? "bg-indigo-50 text-indigo-600" : "bg-orange-50 text-orange-600"
                      }`}
                    >
                      {isWebDAV ? <Globe className="h-4 w-4" /> : <Server className="h-4 w-4" />}
                    </div>
                    <div className="min-w-0">
                      <h3 className="text-sm font-semibold text-slate-900 truncate">
                        {docItem.decryptedTitle}
                      </h3>
                      <div className="flex items-center gap-3 mt-0.5 flex-wrap text-[11px] text-slate-500">
                        <span className={`font-semibold ${isWebDAV ? "text-indigo-700" : "text-orange-700"}`}>
                          {isWebDAV ? "WebDAV" : "Cloudflare R2"}
                        </span>
                        <span className="inline-flex items-center gap-1">
                          {isEncrypted ? (
                            <>
                              <ShieldCheck className="h-3 w-3 text-emerald-600" />
                              AES-256-GCM
                            </>
                          ) : (
                            <>
                              <Unlock className="h-3 w-3 text-amber-600" />
                              Fail Asal (Raw)
                            </>
                          )}
                        </span>
                        {docItem.meta.fileSize && (
                          <span className="font-mono tabular-nums">
                            {formatFileSize(docItem.meta.fileSize)}
                          </span>
                        )}
                        <span className="text-slate-400 truncate max-w-[180px]">
                          {docItem.meta.mimeType}
                        </span>
                      </div>
                    </div>
                  </div>

                  <div className="flex items-center gap-2 shrink-0">
                    <button
                      onClick={() => handleDownloadDocument(docItem)}
                      disabled={downloadingId === docItem.meta.id || deletingId === docItem.meta.id}
                      className="flex items-center gap-1.5 text-xs font-semibold text-sky-700 bg-sky-50 hover:bg-sky-100 px-3 py-1.5 rounded-lg border border-sky-200/60 disabled:opacity-50 transition-colors"
                    >
                      {downloadingId === docItem.meta.id ? (
                        <>
                          <Loader2 className="h-3.5 w-3.5 animate-spin" />
                          {downloadStatus || "Memproses..."}
                        </>
                      ) : (
                        <>
                          <Download className="h-3.5 w-3.5" /> Muat Turun
                        </>
                      )}
                    </button>
                    <button
                      onClick={() => setConfirmDeleteDoc(docItem)}
                      disabled={downloadingId === docItem.meta.id || deletingId === docItem.meta.id}
                      className="flex items-center gap-1.5 text-xs font-semibold text-rose-700 bg-rose-50 hover:bg-rose-100 px-3 py-1.5 rounded-lg border border-rose-200/60 disabled:opacity-50 transition-colors"
                    >
                      {deletingId === docItem.meta.id ? (
                        <Loader2 className="h-3.5 w-3.5 animate-spin" />
                      ) : (
                        <Trash2 className="h-3.5 w-3.5" />
                      )}
                    </button>
                  </div>
                </li>
              );
            })}
          </ul>
        )}
      </div>

      {/* Delete Firestore Vault Document Modal */}
      {confirmDeleteDoc && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/40 backdrop-blur-xs p-4">
          <div className="w-full max-w-md rounded-2xl bg-white p-6 shadow-xl border border-slate-100">
            <div className="flex items-center gap-3 text-rose-600 mb-3">
              <div className="h-10 w-10 rounded-xl bg-rose-50 flex items-center justify-center">
                <Trash2 className="h-5 w-5" />
              </div>
              <div>
                <h3 className="text-base font-bold text-slate-900">Padam Dokumen?</h3>
                <p className="text-xs text-slate-500">Tindakan ini tidak boleh diundur</p>
              </div>
            </div>

            <p className="text-sm text-slate-600 my-4 leading-relaxed">
              Adakah anda pasti mahu memadam fail{" "}
              <strong className="font-semibold text-slate-900 font-mono">
                "{confirmDeleteDoc.decryptedTitle}"
              </strong>{" "}
              daripada{" "}
              {confirmDeleteDoc.meta.storageProvider === "webdav" ? "WebDAV" : "Cloudflare R2"} dan
              pangkalan data anda?
            </p>

            <div className="flex items-center justify-end gap-3 mt-6">
              <button
                type="button"
                onClick={() => setConfirmDeleteDoc(null)}
                className="px-4 py-2 rounded-lg text-sm font-semibold text-slate-600 hover:bg-slate-100 transition-colors"
              >
                Batal
              </button>
              <button
                type="button"
                onClick={() => executeDelete(confirmDeleteDoc)}
                className="px-4 py-2 rounded-lg text-sm font-semibold bg-rose-600 text-white hover:bg-rose-700 shadow-xs transition-colors"
              >
                Padam Fail
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Delete Live WebDAV Item Modal */}
      {confirmDeleteWebdavItem && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/40 backdrop-blur-xs p-4">
          <div className="w-full max-w-md rounded-2xl bg-white p-6 shadow-xl border border-slate-100">
            <div className="flex items-center gap-3 text-rose-600 mb-3">
              <div className="h-10 w-10 rounded-xl bg-rose-50 flex items-center justify-center">
                <Trash2 className="h-5 w-5" />
              </div>
              <div>
                <h3 className="text-base font-bold text-slate-900">Padam daripada WebDAV?</h3>
                <p className="text-xs text-slate-500">Tindakan ini memadam fail terus di pelayan jauh</p>
              </div>
            </div>

            <p className="text-sm text-slate-600 my-4 leading-relaxed">
              Adakah anda pasti mahu memadam{" "}
              <strong className="font-semibold text-slate-900 font-mono">
                "{confirmDeleteWebdavItem.basename}"
              </strong>{" "}
              daripada pelayan WebDAV?
            </p>

            <div className="flex items-center justify-end gap-3 mt-6">
              <button
                type="button"
                onClick={() => setConfirmDeleteWebdavItem(null)}
                className="px-4 py-2 rounded-lg text-sm font-semibold text-slate-600 hover:bg-slate-100 transition-colors"
              >
                Batal
              </button>
              <button
                type="button"
                onClick={() => executeDeleteWebdavItem(confirmDeleteWebdavItem)}
                className="px-4 py-2 rounded-lg text-sm font-semibold bg-rose-600 text-white hover:bg-rose-700 shadow-xs transition-colors"
              >
                Padam Terus
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
