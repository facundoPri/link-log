// Headed browsers steal the owner's focus, so only the owner may ask for one: LINKLOG_HEADED_OK=1 is theirs to set.
// Anyone else asking (--headed, HEADED=1) gets a headless run, with a notice. Every browser launcher goes through this.
let said = false;

/** Whether to show the browser window. `requested` is the flag or environment value that asked for it. */
export function headed(requested: unknown): boolean {
  if (!requested) return false;
  if (process.env.LINKLOG_HEADED_OK === "1") return true;
  if (!said) {
    said = true;
    console.error("Headed mode was requested but LINKLOG_HEADED_OK=1 is not set (only the owner sets it): running headless.");
  }
  return false;
}
