// A project's deploy VM: the exe.dev VM its CLAUDE.md deploys to. With a dev VM, agents reach it
// with a key of its own (~/.ssh/deploy-<vm> on dev), registered by Michael with
// `ssh exe.dev ssh-key add --vm=<vm>` from the Mac: anything that can add exe.dev keys can take over the account,
// so the harness never does that step. One key per VM means adding a VM never touches the other VMs' keys.
// No value imports from host.ts: config.ts imports this file, and host.ts imports config.ts.
import type { Host } from "./host.ts";

const shq = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;

/** exe.dev VM names: lowercase letters, digits and dashes. */
const VM_NAME = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

/** "sarina-app", "sarina-app.exe.xyz" or "https://sarina-app.exe.xyz/" → "sarina-app"; "" stays ""; null if it isn't a VM name. */
export function deployVmName(input: string): string | null {
  const s = input.trim().toLowerCase().replace(/^https?:\/\//, "").replace(/\/.*$/, "").replace(/\.exe\.xyz$/, "");
  if (!s) return "";
  return VM_NAME.test(s) ? s : null;
}

/** The VM names agents must never be given: the dev VM itself and the board's (control) VM. */
export function forbiddenVms(dev: { ssh: string } | null, publicHost: string | null): string[] {
  const vmOf = (h: string | null | undefined) => {
    const m = /^(?:[^@]+@)?([a-z0-9-]+)\.exe\.xyz$/.exec((h ?? "").trim().toLowerCase());
    return m ? m[1] : null;
  };
  return [vmOf(dev?.ssh), vmOf(publicHost)].filter((x): x is string => !!x);
}

export const keyPath = (vm: string) => `~/.ssh/deploy-${vm}`;
export const keyComment = (vm: string) => `aw-dev-deploy-${vm}`;
/** What Michael runs on the Mac to let the key in (only that VM, no account commands). */
export const addCommand = (vm: string, pub: string) => `ssh exe.dev ssh-key add --vm=${vm} ${shq(pub)}`;

// Makes the key if it's missing and points ssh at it for <vm>.exe.xyz. The Include goes first in ~/.ssh/config:
// ssh offers keys in config order, and exe.dev accepts the shared `Host *.exe.xyz` key and only then refuses it
// for a VM outside its list, so the VM's own key has to be offered first. Prints the public key.
const ENSURE_KEY = `set -eu
vm=$1; k="$HOME/.ssh/deploy-$vm"
mkdir -p "$HOME/.ssh/config.d"; chmod 700 "$HOME/.ssh" "$HOME/.ssh/config.d"
[ -f "$k" ] || ssh-keygen -q -t ed25519 -N "" -C "aw-dev-deploy-$vm" -f "$k"
conf="$HOME/.ssh/config.d/aw-deploy-$vm.conf"
printf 'Host %s.exe.xyz\\n  IdentityFile ~/.ssh/deploy-%s\\n  IdentitiesOnly yes\\n  StrictHostKeyChecking accept-new\\n' "$vm" "$vm" > "$conf.tmp"
chmod 600 "$conf.tmp"; mv "$conf.tmp" "$conf"
cfg="$HOME/.ssh/config"; inc='Include config.d/aw-deploy-*.conf'
if [ "$(head -n 1 "$cfg" 2>/dev/null)" != "$inc" ]; then
  { echo "$inc"; echo; [ -f "$cfg" ] && grep -vxF "$inc" "$cfg" || true; } > "$cfg.tmp"
  chmod 600 "$cfg.tmp"; mv "$cfg.tmp" "$cfg"
fi
cat "$k.pub"`;

/** Makes (or keeps) the VM's key on the agents' machine; returns its public key. */
export async function ensureDeployKey(host: Host, vm: string): Promise<string> {
  if (!VM_NAME.test(vm)) throw new Error(`"${vm}" isn't an exe.dev VM name`);
  const r = await host.exec("bash", ["-c", ENSURE_KEY, "_", vm], { timeoutMs: 30_000 });
  const pub = r.stdout.trim().split("\n").at(-1) ?? "";
  if (r.code !== 0 || !pub.startsWith("ssh-")) throw new Error(`couldn't make the key for ${vm} on ${host.name}: ${(r.stderr || r.stdout).trim()}`);
  return pub;
}

export interface DeployVmCheck {
  vm: string;
  /** The agents can log in to it. */
  ok: boolean;
  /** missing-key: save to make it; not-added: Michael has to run `command`; no-vm: exe.dev has no such VM; error: something else. */
  state: "ok" | "missing-key" | "not-added" | "no-vm" | "error";
  detail: string;
  /** With a dev VM and its key made: the line to run on the Mac. */
  command?: string;
}

/**
 * Can the agents log in to the deploy VM? Read-only: it never makes a key. `managed` is true with a dev VM,
 * where the VM has its own key; on this machine agents use its own ssh setup.
 */
export async function checkDeployVm(host: Host, vm: string, managed: boolean): Promise<DeployVmCheck> {
  // Reachable is what matters, whichever key gets in (VMs set up by hand use the shared deploy key).
  const pub = managed ? ((await host.readFile(`${host.paths.home}/.ssh/deploy-${vm}.pub`))?.trim() ?? "") : "";
  const command = pub ? addCommand(vm, pub) : undefined;
  const r = await host.exec("ssh", ["-n", "-o", "BatchMode=yes", "-o", "ConnectTimeout=10", "-o", "StrictHostKeyChecking=accept-new", `${vm}.exe.xyz`, "true"], { timeoutMs: 20_000 });
  const out = (r.stderr || r.stdout).trim();
  if (r.code === 0) return { vm, ok: true, state: "ok", detail: `Agents can reach ${vm}.`, command };
  if (/VM not found|Could not resolve hostname/i.test(out)) return { vm, ok: false, state: "no-vm", detail: `exe.dev has no VM called ${vm} on this account.`, command };
  if (managed && !pub) return { vm, ok: false, state: "missing-key", detail: `Save to make a key for ${vm} on ${host.name}.` };
  if (/restricted to VM|Permission denied/i.test(out)) {
    return { vm, ok: false, state: "not-added", detail: managed ? `Run this on your Mac to let the agents in to ${vm} (and nothing else):` : `This machine's ssh key can't log in to ${vm}.`, command };
  }
  return { vm, ok: false, state: "error", detail: `Couldn't check ${vm}: ${out.split("\n").at(-1) || `ssh exited ${r.code}`}`, command };
}
