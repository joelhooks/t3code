import type { ThreadId } from "@t3tools/contracts/baseSchemas";

/** A list of what may pass, so a setting or secret T3 Code gains later stays out by itself. */
const KEPT = new Set(
  [
    // Who runs the command, and where programs, their files and scratch space are.
    "HOME USER LOGNAME SHELL PATH TMPDIR TMP TEMP",
    // How text and times read.
    "LANG LANGUAGE TZ",
    // Folders someone moved: without these, tools look for their settings in the wrong place.
    "XDG_CONFIG_HOME XDG_DATA_HOME XDG_STATE_HOME XDG_CACHE_HOME",
    "MISE_CONFIG_DIR MISE_DATA_DIR MISE_STATE_DIR MISE_CACHE_DIR MISE_TRUSTED_CONFIG_PATHS",
    // The addresses of the user's own services: systemd, the key store and the ssh agent.
    "XDG_RUNTIME_DIR DBUS_SESSION_BUS_ADDRESS SSH_AUTH_SOCK",
    // Certificates for hosts that public ones do not cover.
    "SSL_CERT_FILE SSL_CERT_DIR NODE_EXTRA_CA_CERTS",
  ].flatMap((names) => names.split(" ")),
);

const PROXIES = new Set(["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "NO_PROXY"]);

/** What cmd.exe and Windows programs need to start at all. Names there ignore case. */
const KEPT_ON_WINDOWS = new Set(
  [
    "SYSTEMROOT SYSTEMDRIVE WINDIR COMSPEC PATHEXT OS NUMBER_OF_PROCESSORS PROCESSOR_ARCHITECTURE",
    "USERNAME USERDOMAIN USERPROFILE HOMEDRIVE HOMEPATH PUBLIC APPDATA LOCALAPPDATA",
    "PROGRAMDATA PROGRAMFILES PROGRAMFILES(X86) PROGRAMW6432 COMMONPROGRAMFILES",
  ].flatMap((names) => names.split(" ")),
);

const isKept = (name: string, value: string, isWindows: boolean): boolean => {
  const upper = name.toUpperCase();
  // Tools read these in either case. One with a login in its address stays out.
  if (PROXIES.has(upper)) return !value.includes("@");
  if (isWindows) return KEPT.has(upper) || KEPT_ON_WINDOWS.has(upper);
  return KEPT.has(name) || name.startsWith("LC_");
};

/** The whole environment of a watch's check. T3 Code's own holds settings no agent may see. */
export const checkEnvironment = (
  host: NodeJS.ProcessEnv,
  threadId: ThreadId,
  isWindows: boolean,
): NodeJS.ProcessEnv => ({
  ...Object.fromEntries(
    Object.entries(host).filter(
      ([name, value]) => value !== undefined && isKept(name, value, isWindows),
    ),
  ),
  T3CODE_THREAD_ID: threadId,
});
