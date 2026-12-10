import express from "express";
import { createClient, AuthType, FileStat, WebDAVClient } from "webdav";

export interface WebDAVConfig {
  url: string;
  username: string;
  password: string;
  basePath: string;
  authType: AuthType;
}

const BITRIX_WORKSPACE_DEFAULT_PATH = "/company/personal/user/1/disk/path/rfnsyhmi's workspace";
const BITRIX_DISK_ROOT_SUFFIX = "/company/personal/user/1/disk/path";

function safeDecodeSegment(seg: string): string {
  try {
    return decodeURIComponent(seg);
  } catch {
    return seg;
  }
}

function getWebDAVConfig(): { configured: boolean; config?: WebDAVConfig; error?: string; safeHost?: string; isBitrix24?: boolean } {
  const rawUrl = (process.env.WEBDAV_URL || "").trim();
  const username = (process.env.WEBDAV_USER || "").trim();
  const password = process.env.WEBDAV_PASS || "";
  const rawBasePath = (process.env.WEBDAV_BASE_PATH || "").trim();
  const authMode = (process.env.WEBDAV_AUTH_TYPE || "password").trim().toLowerCase();

  if (!rawUrl || !username || !password) {
    return {
      configured: false,
      error: "Pemboleh ubah persekitaran WEBDAV_URL, WEBDAV_USER, atau WEBDAV_PASS belum ditetapkan pada pelayan.",
    };
  }

  let parsedUrl: URL;
  try {
    parsedUrl = new URL(rawUrl);
  } catch {
    return {
      configured: false,
      error: "Format WEBDAV_URL tidak sah. Gunakan URL penuh bermula dengan https://.",
    };
  }

  if (parsedUrl.protocol !== "https:" && parsedUrl.protocol !== "http:") {
    return {
      configured: false,
      error: "WEBDAV_URL mesti menggunakan protokol http:// atau https://.",
    };
  }

  // Block cloud metadata / loopback SSRF targets
  const hostname = parsedUrl.hostname.toLowerCase();
  if (
    hostname === "169.254.169.254" ||
    hostname === "metadata.google.internal" ||
    hostname === "127.0.0.1" ||
    hostname === "localhost" ||
    hostname === "::1"
  ) {
    return {
      configured: false,
      error: "Hos WEBDAV_URL tidak dibenarkan atas faktor keselamatan.",
    };
  }

  // Strip query params (e.g. ?_uls=...) and trailing slashes from WEBDAV_URL
  const urlPathname = parsedUrl.pathname.replace(/\/+$/, "");
  const cleanEndpointUrl = `${parsedUrl.origin}${urlPathname}`;
  const isBitrix24 = hostname.includes("bitrix24");
  const decodedUrlPathname = safeDecodeSegment(urlPathname).toLowerCase();

  const authType =
    authMode === "auto"
      ? AuthType.Auto
      : authMode === "digest"
      ? AuthType.Digest
      : AuthType.Password;

  let cleanBasePath = "";
  if (rawBasePath && rawBasePath !== "/") {
    cleanBasePath = sanitizeSegmentPath(rawBasePath);
    // Avoid doubling prefix if WEBDAV_URL already includes the Bitrix disk root path
    if (
      urlPathname &&
      decodedUrlPathname.endsWith(BITRIX_DISK_ROOT_SUFFIX) &&
      cleanBasePath.toLowerCase().startsWith(BITRIX_DISK_ROOT_SUFFIX)
    ) {
      cleanBasePath = cleanBasePath.slice(BITRIX_DISK_ROOT_SUFFIX.length) || "";
    }
  } else if (isBitrix24) {
    // Smart Bitrix24 default for rfnsyhmi's workspace
    if (!urlPathname || urlPathname === "/") {
      cleanBasePath = BITRIX_WORKSPACE_DEFAULT_PATH;
    } else if (decodedUrlPathname.endsWith(BITRIX_DISK_ROOT_SUFFIX)) {
      cleanBasePath = "/rfnsyhmi's workspace";
    }
  }

  const safeHost = cleanBasePath
    ? `${cleanEndpointUrl}${cleanBasePath}`
    : cleanEndpointUrl;

  return {
    configured: true,
    safeHost,
    isBitrix24,
    config: {
      url: cleanEndpointUrl,
      username,
      password,
      basePath: cleanBasePath,
      authType,
    },
  };
}

function sanitizeSegmentPath(rawPath: string): string {
  if (typeof rawPath !== "string") {
    throw new Error("Laluan fail tidak sah.");
  }
  if (rawPath.includes("\0")) {
    throw new Error("Aksara tidak sah dalam laluan fail.");
  }

  // Strip any pasted query string or hash (e.g. ?_uls=...)
  const withoutQuery = rawPath.split("?")[0].split("#")[0];
  const normalized = withoutQuery.replace(/\\/g, "/");
  const rawSegments = normalized.split("/").filter((seg) => seg.length > 0);
  const segments: string[] = [];

  for (const rawSeg of rawSegments) {
    const decoded = safeDecodeSegment(rawSeg);
    if (decoded === "." || decoded === ".." || rawSeg === "." || rawSeg === "..") {
      throw new Error("Laluan traversal ('..') tidak dibenarkan.");
    }
    if (decoded.includes("/") || decoded.includes("\\") || decoded.includes("\0")) {
      throw new Error("Aksara tidak sah dalam segmen laluan fail.");
    }
    segments.push(decoded);
  }

  return segments.length > 0 ? `/${segments.join("/")}` : "/";
}

function resolveTargetPath(basePath: string, userPath: unknown): string {
  const safeUserPath =
    typeof userPath === "string" && userPath.trim().length > 0
      ? sanitizeSegmentPath(userPath.trim())
      : "/";

  if (!basePath || basePath === "/") {
    return safeUserPath;
  }
  if (safeUserPath === "/") {
    return basePath;
  }
  return `${basePath}${safeUserPath}`;
}

function stripBasePath(basePath: string, fullFilename: string): string {
  const cleanFull = sanitizeSegmentPath(fullFilename);
  if (!basePath || basePath === "/") return cleanFull;
  if (cleanFull.toLowerCase() === basePath.toLowerCase()) return "/";
  if (cleanFull.toLowerCase().startsWith(`${basePath.toLowerCase()}/`)) {
    return cleanFull.slice(basePath.length);
  }
  return cleanFull;
}

function getClient(cfg: WebDAVConfig): WebDAVClient {
  return createClient(cfg.url, {
    username: cfg.username,
    password: cfg.password,
    authType: cfg.authType,
  });
}

function formatWebDAVError(error: any, isBitrix24?: boolean): { status: number; message: string } {
  const httpStatus = error?.status || error?.response?.status;
  if (httpStatus === 401 || httpStatus === 403) {
    return {
      status: httpStatus,
      message: isBitrix24
        ? "Pengesahan Bitrix24 ditolak (401/403). Sila pastikan WEBDAV_PASS menggunakan Application Password daripada Security -> Application passwords (Documents), bukan kata laluan utama."
        : "Pengesahan WebDAV gagal (401/403). Sila semak WEBDAV_USER dan WEBDAV_PASS.",
    };
  }
  if (httpStatus === 404) {
    return {
      status: 404,
      message: "Fail atau direktori tidak ditemui pada pelayan WebDAV (404).",
    };
  }
  if (httpStatus === 405) {
    return {
      status: 405,
      message: "Kaedah WebDAV tidak disokong pada URL ini (405). Sila semak pautan Network Drive WebDAV anda.",
    };
  }
  return {
    status: typeof httpStatus === "number" && httpStatus >= 400 ? httpStatus : 500,
    message: error?.message || "Ralat berhubung dengan pelayan WebDAV.",
  };
}

export const webdavRouter = express.Router();

// 1. Check WebDAV Connection Status
webdavRouter.get("/status", async (_req, res) => {
  const check = getWebDAVConfig();
  if (!check.configured || !check.config) {
    return res.json({
      configured: false,
      connected: false,
      error: check.error,
    });
  }

  try {
    const client = getClient(check.config);
    const rootTarget = check.config.basePath || "/";
    await client.getDirectoryContents(rootTarget);

    res.json({
      configured: true,
      connected: true,
      host: check.safeHost,
      basePath: check.config.basePath || "/",
      isBitrix24: Boolean(check.isBitrix24),
    });
  } catch (error: any) {
    const formatted = formatWebDAVError(error, check.isBitrix24);
    console.warn("WebDAV status check warning:", formatted.message);
    res.json({
      configured: true,
      connected: false,
      host: check.safeHost,
      basePath: check.config.basePath || "/",
      isBitrix24: Boolean(check.isBitrix24),
      error: formatted.message,
    });
  }
});

// 2. List WebDAV Directory Contents
webdavRouter.get("/list", async (req, res) => {
  const check = getWebDAVConfig();
  if (!check.configured || !check.config) {
    return res.status(503).json({
      error: "WEBDAV_NOT_CONFIGURED",
      message: check.error || "WebDAV belum dikonfigurasi pada pelayan.",
    });
  }

  try {
    const targetPath = resolveTargetPath(check.config.basePath, req.query.path);
    const client = getClient(check.config);
    const contents = (await client.getDirectoryContents(targetPath)) as FileStat[];

    const items = contents.map((item) => {
      const relPath = stripBasePath(check.config!.basePath, item.filename);
      return {
        path: relPath,
        basename: item.basename,
        type: item.type,
        size: item.size || 0,
        lastmod: item.lastmod,
        mime: item.mime || (item.type === "directory" ? "inode/directory" : "application/octet-stream"),
        isEncrypted: item.type === "file" && item.basename.endsWith(".enc"),
      };
    });

    // Sort directories first, then alphabetically
    items.sort((a, b) => {
      if (a.type !== b.type) return a.type === "directory" ? -1 : 1;
      return a.basename.localeCompare(b.basename);
    });

    res.json({
      currentPath: stripBasePath(check.config.basePath, targetPath),
      items,
    });
  } catch (error: any) {
    const formatted = formatWebDAVError(error, check.isBitrix24);
    res.status(formatted.status).json({
      error: "WEBDAV_LIST_ERROR",
      message: formatted.message,
    });
  }
});

// 3. Create Directory (MKCOL)
webdavRouter.post("/mkdir", async (req, res) => {
  const check = getWebDAVConfig();
  if (!check.configured || !check.config) {
    return res.status(503).json({
      error: "WEBDAV_NOT_CONFIGURED",
      message: check.error || "WebDAV belum dikonfigurasi pada pelayan.",
    });
  }

  try {
    const { path: folderPath } = req.body || {};
    if (!folderPath || typeof folderPath !== "string") {
      return res.status(400).json({ error: "INVALID_PATH", message: "Nama folder diperlukan." });
    }

    const targetPath = resolveTargetPath(check.config.basePath, folderPath);
    if (targetPath === "/" || targetPath === check.config.basePath) {
      return res.status(400).json({ error: "INVALID_PATH", message: "Tidak boleh mencipta direktori akar." });
    }

    const client = getClient(check.config);
    await client.createDirectory(targetPath, { recursive: true });

    res.json({
      message: "Folder berjaya dicipta",
      path: stripBasePath(check.config.basePath, targetPath),
    });
  } catch (error: any) {
    const formatted = formatWebDAVError(error, check.isBitrix24);
    res.status(formatted.status).json({
      error: "WEBDAV_MKDIR_ERROR",
      message: formatted.message,
    });
  }
});

// 4. Upload File to WebDAV (supports both E2EE .enc JSON payload and raw binary files)
webdavRouter.post("/upload", async (req, res) => {
  const check = getWebDAVConfig();
  if (!check.configured || !check.config) {
    return res.status(503).json({
      error: "WEBDAV_NOT_CONFIGURED",
      message: check.error || "WebDAV belum dikonfigurasi pada pelayan.",
    });
  }

  try {
    const { path: filePath, base64Data } = req.body || {};
    if (!filePath || typeof filePath !== "string" || !base64Data || typeof base64Data !== "string") {
      return res.status(400).json({
        error: "MISSING_PARAMETERS",
        message: "Parameter 'path' dan 'base64Data' diperlukan untuk muat naik WebDAV.",
      });
    }

    const targetPath = resolveTargetPath(check.config.basePath, filePath);
    if (targetPath === "/") {
      return res.status(400).json({ error: "INVALID_PATH", message: "Laluan fail tidak sah." });
    }

    const client = getClient(check.config);
    const buffer = Buffer.from(base64Data, "base64");

    // Ensure parent directory exists if nested
    const lastSlash = targetPath.lastIndexOf("/");
    if (lastSlash > 0) {
      const parentDir = targetPath.slice(0, lastSlash);
      if (parentDir && parentDir !== "/") {
        try {
          await client.createDirectory(parentDir, { recursive: true });
        } catch {
          // Ignore if parent directory already exists on strict WebDAV servers
        }
      }
    }

    await client.putFileContents(targetPath, buffer, { overwrite: true });

    res.json({
      message: "Success",
      path: stripBasePath(check.config.basePath, targetPath),
      size: buffer.length,
    });
  } catch (error: any) {
    const formatted = formatWebDAVError(error, check.isBitrix24);
    console.error("WebDAV Upload Error:", formatted.message);
    res.status(formatted.status).json({
      error: "WEBDAV_UPLOAD_ERROR",
      message: formatted.message,
    });
  }
});

// 5. Download File from WebDAV
webdavRouter.get("/download", async (req, res) => {
  const check = getWebDAVConfig();
  if (!check.configured || !check.config) {
    return res.status(503).json({
      error: "WEBDAV_NOT_CONFIGURED",
      message: check.error || "WebDAV belum dikonfigurasi pada pelayan.",
    });
  }

  try {
    const rawPath = req.query.path;
    if (!rawPath || typeof rawPath !== "string") {
      return res.status(400).json({ error: "INVALID_PATH", message: "Parameter 'path' diperlukan." });
    }

    const targetPath = resolveTargetPath(check.config.basePath, rawPath);
    if (targetPath === "/") {
      return res.status(400).json({ error: "INVALID_PATH", message: "Tidak boleh memuat turun direktori akar." });
    }

    const client = getClient(check.config);
    const data = await client.getFileContents(targetPath, { format: "binary" });
    const buffer = Buffer.isBuffer(data) ? data : Buffer.from(data as ArrayBuffer);

    const filename = targetPath.split("/").pop() || "download";
    const safeFilename = filename.replace(/["\r\n/\\]/g, "_");

    res.setHeader("Content-Type", "application/octet-stream");
    res.setHeader("Content-Disposition", `attachment; filename="${safeFilename}"`);
    res.setHeader("Content-Length", buffer.length.toString());
    res.send(buffer);
  } catch (error: any) {
    const formatted = formatWebDAVError(error, check.isBitrix24);
    res.status(formatted.status).json({
      error: formatted.status === 404 ? "NoSuchKey" : "WEBDAV_DOWNLOAD_ERROR",
      message: formatted.message,
    });
  }
});

// 6. Delete File or Folder from WebDAV
webdavRouter.delete("/file", async (req, res) => {
  const check = getWebDAVConfig();
  if (!check.configured || !check.config) {
    return res.status(503).json({
      error: "WEBDAV_NOT_CONFIGURED",
      message: check.error || "WebDAV belum dikonfigurasi pada pelayan.",
    });
  }

  try {
    const rawPath = req.query.path || req.body?.path;
    if (!rawPath || typeof rawPath !== "string") {
      return res.status(400).json({ error: "INVALID_PATH", message: "Parameter 'path' diperlukan." });
    }

    const targetPath = resolveTargetPath(check.config.basePath, rawPath);
    if (targetPath === "/" || targetPath === check.config.basePath) {
      return res.status(400).json({ error: "INVALID_PATH", message: "Tidak dibenarkan memadam direktori akar." });
    }

    const client = getClient(check.config);
    await client.deleteFile(targetPath);

    res.json({ message: "Fail berjaya dipadam dari pelayan WebDAV." });
  } catch (error: any) {
    const formatted = formatWebDAVError(error, check.isBitrix24);
    res.status(formatted.status).json({
      error: "WEBDAV_DELETE_ERROR",
      message: formatted.message,
    });
  }
});
