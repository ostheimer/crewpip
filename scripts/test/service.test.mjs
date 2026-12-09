import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import { once } from "node:events";
import { promisify } from "node:util";
import { execFile, execFileSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";

const run = promisify(execFile);
const repo = fileURLToPath(new URL("../..", import.meta.url));

// Legt eine lauffähige Kopie des laufenden node unter dest ab. Builds mit ausgelagerter
// Bibliothek (Homebrew: @rpath/libnode.*.dylib, Suchpfad @loader_path/../lib) finden diese in
// einer reinen Kopie nicht; dann verweist ein Symlink im lib-Nachbarordner auf die Originale.
function copyNode(dest) {
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  fs.copyFileSync(process.execPath, dest, fs.constants.COPYFILE_FICLONE);
  if (process.platform !== "darwin") return;
  const real = fs.realpathSync(process.execPath);
  const linked = execFileSync("otool", ["-L", real], { encoding: "utf8" });
  const libs = linked.match(/@rpath\/(\S+\.dylib)/g) ?? [];
  for (const ref of libs) {
    const name = ref.slice("@rpath/".length);
    const source = path.join(path.dirname(real), "..", "lib", name);
    if (!fs.existsSync(source)) throw new Error("libnode fehlt für die Node-Kopie: " + source);
    const target = path.join(path.dirname(dest), "..", "lib", name);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    try {
      fs.symlinkSync(fs.realpathSync(source), target);
    } catch (error) {
      if (error.code !== "EEXIST") throw error;
    }
  }
}

for (const [action, managed] of [
  ["install", true],
  ["install", false],
  ["restart", true],
  ["restart", false],
]) {
  test(
    action +
      " nach Node-Upgrade erhält " +
      (managed ? "den verwalteten Suchpfad des Runners" : "einen individuellen PATH"),
    async (t) => {
      const sandbox = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "crewpip-node-upgrade-")));
      t.after(() => fs.rmSync(sandbox, { recursive: true, force: true }));
      const checkout = path.join(sandbox, "checkout");
      fs.mkdirSync(checkout);
      fs.cpSync(path.join(repo, "scripts"), path.join(checkout, "scripts"), { recursive: true });
      fs.symlinkSync(path.join(repo, "node_modules"), path.join(checkout, "node_modules"));
      const entry = path.join(checkout, "apps/daemon/dist/index.js");
      fs.mkdirSync(path.dirname(entry), { recursive: true });
      fs.writeFileSync(entry, "");
      const bin = path.join(sandbox, "bin");
      fs.mkdirSync(bin);
      const marker = path.join(sandbox, "loaded");
      fs.writeFileSync(
        path.join(bin, "launchctl"),
        `#!/bin/sh
case "$1" in
  print) echo 'Could not find service' >&2; exit 113 ;;
  bootout) rm -f "$HOME/loaded"; exit 0 ;;
  bootstrap) touch "$HOME/loaded"; exit 0 ;;
esac
exit 1
`,
        { mode: 0o700 },
      );
      const server = http.createServer((req, res) => {
        const ok = fs.existsSync(marker) && req.headers["x-crewpip-token"] === "fixture-only";
        res.writeHead(ok ? 200 : 401, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok }));
      });
      t.after(() => server.close());
      server.listen(0, "127.0.0.1");
      await once(server, "listening");
      const env = {
        CREWPIP_PORT: String(server.address().port),
        CREWPIP_TOKEN: "fixture-only",
        APP_SETTING: "retain",
      };
      const previous = path.join(sandbox, "Cellar/node/old/bin/node");
      const next = path.join(sandbox, "Cellar/node/new/bin/node");
      fs.mkdirSync(path.dirname(next), { recursive: true });
      copyNode(next);
      const nextBin = path.dirname(next),
        priorBin = path.dirname(previous);
      const testCli = path.join(nextBin, "claude");
      fs.writeFileSync(testCli, "#!/bin/sh\nexit 0\n", { mode: 0o700 });
      const command = path.join(checkout, "scripts/service.mjs");
      const serviceEnv = {
        HOME: sandbox,
        PATH: bin + ":" + process.env.PATH,
        CREWPIP_PORT: env.CREWPIP_PORT,
        CREWPIP_TOKEN: "fixture-only",
      };
      const custom = path.join(sandbox, "company tools");
      const plist = path.join(sandbox, "Library/LaunchAgents/crewpip.plist");
      let searchPath;
      if (managed) {
        fs.mkdirSync(priorBin, { recursive: true });
        copyNode(previous);
        await run(previous, [command, "install"], { env: serviceEnv, timeout: 15000 });
        const initial = JSON.parse(execFileSync("plutil", ["-convert", "json", "-o", "-", plist]));
        assert.equal(initial.ProgramArguments[0], previous);
        searchPath = initial.EnvironmentVariables.PATH.split(":");
        assert.equal(searchPath[0], priorBin);
        searchPath.splice(1, 0, custom);
        // Eine vorhandene Referenz desselben Zielpfads darf keine Dublette erzeugen.
        if (action === "install") searchPath.push(nextBin);
        fs.rmSync(previous);
      } else {
        searchPath = [custom, priorBin, "/usr/bin"];
      }
      env.PATH = searchPath.join(":");
      const installed = {
        Label: "crewpip",
        ProgramArguments: [previous, entry, "extra argument"],
        WorkingDirectory: checkout,
        EnvironmentVariables: env,
        KeepAlive: true,
        RunAtLoad: true,
        ThrottleInterval: 12,
      };
      fs.mkdirSync(path.dirname(plist), { recursive: true });
      fs.writeFileSync(
        plist,
        execFileSync("plutil", ["-convert", "binary1", "-o", "-", "--", "-"], {
          input: JSON.stringify(installed),
        }),
        { mode: 0o600 },
      );
      await run(next, [command, action], {
        env: serviceEnv,
        timeout: 15000,
      });
      const actual = JSON.parse(execFileSync("plutil", ["-convert", "json", "-o", "-", plist]));
      assert.equal(actual.ProgramArguments[0], next);
      if (managed) {
        const runner = pathToFileURL(path.join(repo, "apps/daemon/src/runner/apps.ts")).href;
        const found = execFileSync(
          next,
          [
            "--input-type=module",
            "-e",
            `import {claudeApp} from ${JSON.stringify(runner)}; console.log(claudeApp.bin());`,
          ],
          { env: { HOME: sandbox, PATH: actual.EnvironmentVariables.PATH }, encoding: "utf8" },
        ).trim();
        assert.equal(found, testCli);
      }
      const expectedPath = managed
        ? [nextBin, ...searchPath.slice(1).filter((dir) => dir !== nextBin)]
        : searchPath;
      assert.deepEqual(actual, {
        ...installed,
        ProgramArguments: [next, entry, "extra argument"],
        EnvironmentVariables: { ...env, PATH: expectedPath.join(":") },
      });
      assert.equal(fs.statSync(plist).mode & 0o777, 0o600);
    },
  );
}

const standardBins = ["/opt/homebrew/bin", "/usr/local/bin", "/usr/bin", "/bin", "/usr/sbin", "/sbin"];

test("Standardverzeichnisse bleiben nach einem Node-Wechsel einmal in ihrer ursprünglichen Rangfolge", async () => {
  const { serviceRuntime, daemonEntry } = await import("../service-runtime.mjs");
  const nextBin = path.dirname(process.execPath);
  const custom = "/company tools";
  for (const previousBin of standardBins) {
    const previousPath = [...new Set([previousBin, custom, ...standardBins, "/other tools"])];
    const configuration = {
      ProgramArguments: [path.join(previousBin, "node"), daemonEntry(repo)],
      EnvironmentVariables: { PATH: previousPath.join(":") },
    };
    const expected = [...new Set([nextBin, custom, ...standardBins, "/other tools"])];
    assert.deepEqual(serviceRuntime(repo, configuration).searchPath.split(":"), expected, previousBin);
    configuration.EnvironmentVariables.PATH = [custom, previousBin, "/other tools"].join(":");
    assert.equal(serviceRuntime(repo, configuration).searchPath, configuration.EnvironmentVariables.PATH);
  }
});

const runtimeCases = [
  { action: "restart", upgrade: true, managed: true, systemNode: true },
  { action: "migrate", upgrade: true, managed: true },
  { action: "migrate", upgrade: true, managed: false },
  { action: "migrate", upgrade: false, managed: true },
  {
    action: "restart",
    upgrade: false,
    managed: true,
    sameCheckout: true,
    nodeFlags: ["--enable-source-maps"],
  },
  { action: "restart", upgrade: false, managed: true, sameCheckout: true, nodeFlags: ["--trace-gc"] },
  {
    action: "install",
    upgrade: true,
    managed: true,
    nodeFlags: ["--require", "node:util", "--conditions=fixture", "--enable-source-maps"],
  },
  ...["install", "restart"].flatMap((action) =>
    [false, true].map((upgrade) => ({ action, upgrade, managed: true })),
  ),
];

for (const { action, upgrade, managed, systemNode, sameCheckout, nodeFlags = [] } of runtimeCases) {
  const setup = systemNode
    ? "System-CLI nach Node-Wechsel"
    : sameCheckout
      ? "bestehender Checkout"
      : "Ersatzcheckout";
  test(`${nodeFlags.length ? "Node-Optionen " + nodeFlags[0] + ", " : ""}${setup} bei ${action}, ${upgrade ? "neuer" : "gleicher"} Node und ${managed ? "verwaltetem" : "individuellem"} PATH`, async (t) => {
    const { legacyName, oldLabel } = await import("../migration.mjs");
    const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "crewpip-checkout-")));
    const pidFile = path.join(home, "fixture.pid");
    t.after(() => {
      try {
        if (fs.existsSync(pidFile)) process.kill(Number(fs.readFileSync(pidFile, "utf8")), "SIGTERM");
      } finally {
        fs.rmSync(home, { recursive: true, force: true });
      }
    });
    const checkout = path.join(home, "replacement");
    const priorCheckout = sameCheckout ? checkout : path.join(home, "previous");
    const daemon = "apps/daemon/dist/index.js";
    const args = action === "migrate" && upgrade ? [] : ["--example", "extra value"];
    const newBin = path.join(home, systemNode ? ".nvm/versions/node/v22.18.0/bin" : "v2/bin");
    const oldBin = systemNode ? "/usr/bin" : upgrade ? path.join(home, "v1/bin") : newBin;
    const custom = path.join(home, "company/bin");
    for (const bin of [newBin, custom]) {
      fs.mkdirSync(bin, { recursive: true });
      fs.writeFileSync(path.join(bin, "claude"), "#!/bin/sh\nexit 0\n", { mode: 0o700 });
    }
    const node = path.join(newBin, "node");
    copyNode(node);
    const runner = pathToFileURL(path.join(repo, "apps/daemon/src/runner/apps.ts")).href;
    for (const root of new Set([priorCheckout, checkout])) {
      const entry = path.join(root, daemon);
      fs.mkdirSync(path.dirname(entry), { recursive: true });
      fs.writeFileSync(
        entry,
        `
const http = require("node:http");
import(${JSON.stringify(runner)}).then(({ claudeApp }) => {
  // ok wie beim echten Dienst: restart und install verlangen einen gesunden Bericht (#68).
  const report = { ok: true, entry: __filename, cwd: process.cwd(), args: process.argv.slice(2), nodeFlags: process.execArgv, node: process.execPath, cli: claudeApp.bin(), setting: process.env.APP_SETTING, path: process.env.PATH };
  http.createServer((req, res) => {
    res.writeHead(req.headers["x-crewpip-token"] === "fixture-only" ? 200 : 401, { "content-type": "application/json" });
    res.end(JSON.stringify(report));
  }).listen(Number(process.env.CREWPIP_PORT), "127.0.0.1");
});
`,
      );
    }
    fs.cpSync(path.join(repo, "scripts"), path.join(checkout, "scripts"), { recursive: true });
    fs.symlinkSync(path.join(repo, "node_modules"), path.join(checkout, "node_modules"));
    const shimDir = path.join(home, "test-bin");
    fs.mkdirSync(shimDir);
    // launchd ist ersetzt. Der übernommene Interpreter startet den ausgewählten
    // Build tatsächlich im konfigurierten Arbeitsverzeichnis mit der Plist-Umgebung.
    const launchctl = path.join(shimDir, "launchctl");
    fs.writeFileSync(
      launchctl,
      `#!/usr/bin/python3
import os, pathlib, plistlib, subprocess, sys
pid = pathlib.Path.home() / "fixture.pid"
action = sys.argv[1]
if action == "print":
    print("Could not find service", file=sys.stderr)
    sys.exit(113)
if action == "getenv":
    sys.exit(1)
if action == "bootout":
    sys.exit(0)
if action != "bootstrap":
    sys.exit(2)
with open(sys.argv[3], "rb") as f:
    doc = plistlib.load(f)
with open(os.devnull, "r+b") as devnull:
    child = subprocess.Popen(doc["ProgramArguments"], cwd=doc["WorkingDirectory"],
        env={"HOME": str(pathlib.Path.home()), **doc["EnvironmentVariables"]},
        stdin=devnull, stdout=devnull, stderr=devnull, start_new_session=True)
pid.write_text(str(child.pid))
`,
      { mode: 0o700 },
    );

    const reservation = http.createServer();
    reservation.listen(0, "127.0.0.1");
    await once(reservation, "listening");
    const port = reservation.address().port;
    await new Promise((resolve) => reservation.close(resolve));
    const migration = action === "migrate";
    const label = migration ? oldLabel : "crewpip";
    const data = path.join(home, migration ? "." + legacyName : ".crewpip");
    fs.mkdirSync(data);
    fs.writeFileSync(path.join(data, "token"), "fixture-only\n");
    const agents = path.join(home, "Library/LaunchAgents");
    const env = { HOME: home, PATH: shimDir + ":" + process.env.PATH };
    const fallbackBins = systemNode ? standardBins : ["/usr/bin"];
    const searchPath = managed
      ? [...new Set([oldBin, custom, ...fallbackBins])]
      : [custom, oldBin, ...fallbackBins];
    const expectedPath = managed ? [newBin, custom, ...fallbackBins] : searchPath;
    const systemCli = (search) =>
      execFileSync("getconf", ["ARG_MAX"], {
        env: { HOME: home, PATH: search },
        encoding: "utf8",
      }).trim();
    if (systemNode) assert.match(systemCli(searchPath.join(":")), /^\d+$/);
    fs.mkdirSync(agents, { recursive: true });
    fs.writeFileSync(
      path.join(agents, label + ".plist"),
      execFileSync("plutil", ["-convert", "binary1", "-o", "-", "--", "-"], {
        input: JSON.stringify({
          Label: label,
          ProgramArguments: [path.join(oldBin, "node"), ...nodeFlags, path.join(priorCheckout, daemon), ...args],
          WorkingDirectory: priorCheckout,
          EnvironmentVariables: {
            [(migration ? legacyName.toUpperCase() : "CREWPIP") + "_PORT"]: String(port),
            APP_SETTING: "retain",
            PATH: searchPath.join(":"),
          },
        }),
      }),
    );
    const currentPlist = path.join(agents, "crewpip.plist");
    const previousInode = sameCheckout ? fs.statSync(currentPlist).ino : null;
    await run(node, [path.join(checkout, "scripts/service.mjs"), action], { env, timeout: 20000 });
    if (sameCheckout) assert.equal(fs.statSync(currentPlist).ino, previousInode, "Passende Plist wurde ersetzt");
    if (migration) {
      // Den übernommenen, zuvor gestoppten Dienst direkt laden. Ein zusätzliches
      // install oder restart würde einen Migrationsfehler in der Plist verdecken.
      await run(launchctl, ["bootstrap", "gui/test", path.join(agents, "crewpip.plist")], { env });
    }
    const endpoint = "http://127.0.0.1:" + port + "/api/health";
    let health;
    for (let attempt = 0; attempt < 30 && !health; attempt++) {
      health = await fetch(endpoint, { headers: { "x-crewpip-token": "fixture-only" } }).catch(() => null);
      if (!health) await new Promise((resolve) => setTimeout(resolve, 100));
    }
    assert.equal(health?.status, 200, "Der gestartete Test-Build muss erreichbar sein");
    const report = await health.json();
    if (systemNode) assert.match(systemCli(report.path), /^\d+$/);
    assert.equal(report.entry, path.join(checkout, daemon), "Health antwortet aus dem falschen Checkout");
    assert.equal(report.cwd, checkout);
    assert.equal(
      report.cli,
      path.join(managed ? newBin : custom, "claude"),
      "Der Runner findet die zugesagte CLI nicht",
    );
    assert.deepEqual(report, {
      ok: true,
      entry: path.join(checkout, daemon),
      cwd: checkout,
      args,
      nodeFlags,
      node,
      cli: report.cli,
      setting: "retain",
      path: expectedPath.join(":"),
    });
  });
}

test("Node-Optionen dürfen einen fremden Einstieg oder den Optionswert eines Preloads nicht zum Daemon machen", async () => {
  const { serviceRuntime, daemonEntry } = await import("../service-runtime.mjs");
  const entry = daemonEntry("/previous");
  const standalone = { ProgramArguments: [process.execPath, "--", entry, "trailing"] };
  assert.deepEqual(serviceRuntime(repo, standalone).args, [process.execPath, "--", daemonEntry(repo), "trailing"]);
  for (const args of [
    [process.execPath, "/foreign.js", entry],
    [process.execPath, "--require", entry, "/foreign.js"],
    [process.execPath, "--require", entry],
    [process.execPath, "--check", entry],
    [process.execPath, "--unknown-option", entry],
    ["/bin/sh", "--", entry],
  ]) {
    assert.throws(() => serviceRuntime(repo, { ProgramArguments: args }), /Startkonfiguration|Startskript/);
  }
  assert.throws(() => serviceRuntime(repo, standalone, { allowNodeOptions: false }), /Startskript/);
});

// #32: launchctl bootout kehrt sofort zurück, während launchd den alten Prozess noch beendet
// (Zustand „SIGTERMed“). Ein bootstrap in diesem Fenster scheitert mit Fehler 5. Die Attrappe
// bildet das nach: Nach bootout bleibt der Dienst zwei Sekunden ausgetragen-in-Arbeit, und
// bootstrap scheitert, solange er noch eingetragen ist.
const launchdStub = `#!/bin/sh
s="$HOME/launchd"
now=$(date +%s)
if [ -f "$s/terminating" ] && [ "$now" -ge "$(cat "$s/terminating")" ]; then rm -f "$s/terminating"; fi
case "$1" in
  print)
    case "$2" in */crewpip) ;; *) echo 'Could not find service' >&2; exit 113 ;; esac
    if [ -f "$s/terminating" ]; then echo 'state = SIGTERMed'; exit 0; fi
    if [ -f "$s/loaded" ]; then echo 'state = running'; exit 0; fi
    echo 'Could not find service' >&2; exit 113 ;;
  bootout)
    if [ -f "$s/loaded" ]; then rm -f "$s/loaded"; echo $((now + 2)) > "$s/terminating"; exit 0; fi
    if [ -f "$s/terminating" ]; then exit 0; fi
    echo 'Boot-out failed: 3: No such process' >&2; exit 3 ;;
  bootstrap)
    echo bootstrap >> "$s/calls"
    if [ -f "$s/terminating" ] || [ -f "$s/loaded" ] || [ -f "$s/always-fail" ]; then
      echo 'Bootstrap failed: 5: Input/output error' >&2; exit 5
    fi
    if [ -f "$s/fail-once" ]; then rm -f "$s/fail-once"; echo 'Bootstrap failed: 5: Input/output error' >&2; exit 5; fi
    touch "$s/loaded"; exit 0 ;;
esac
exit 1
`;

async function launchdSandbox(t) {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "crewpip-bootstrap-")));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const checkout = path.join(home, "checkout");
  fs.mkdirSync(checkout);
  fs.cpSync(path.join(repo, "scripts"), path.join(checkout, "scripts"), { recursive: true });
  fs.symlinkSync(path.join(repo, "node_modules"), path.join(checkout, "node_modules"));
  const entry = path.join(checkout, "apps/daemon/dist/index.js");
  fs.mkdirSync(path.dirname(entry), { recursive: true });
  fs.writeFileSync(entry, "");
  const bin = path.join(home, "bin");
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, "launchctl"), launchdStub, { mode: 0o700 });
  const state = path.join(home, "launchd");
  fs.mkdirSync(state);
  // Nach install liest restart die Umgebung aus der Plist; das Token kommt dann aus der Datei.
  fs.mkdirSync(path.join(home, ".crewpip"), { mode: 0o700 });
  fs.writeFileSync(path.join(home, ".crewpip/token"), "fixture-only\n");
  // Health antwortet nur, solange launchd den Dienst als laufend führt; sonst ist der Port wie
  // bei einem beendeten Dienst zu. Liegt "stuck" bereit, meldet er sich gestört wie im Hänger (#68).
  const server = http.createServer((req, res) => {
    if (!fs.existsSync(path.join(state, "loaded"))) {
      req.socket.destroy();
      return;
    }
    if (req.headers["x-crewpip-token"] !== "fixture-only") {
      res.writeHead(401, { "content-type": "application/json" }).end("{}");
      return;
    }
    const stuck = fs.existsSync(path.join(state, "stuck"));
    res.writeHead(stuck ? 503 : 200, { "content-type": "application/json" });
    res.end(JSON.stringify(stuck
      ? { ok: false, version: "fixture", checks: { database: { ok: true, ms: 0 }, files: { ok: false, ms: 500, error: "Dateizugriff kam nach 500 ms nicht zurück" } } }
      : { ok: true, version: "fixture" }));
  });
  t.after(() => server.close());
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const env = {
    HOME: home,
    PATH: bin + ":" + process.env.PATH,
    CREWPIP_PORT: String(server.address().port),
    CREWPIP_TOKEN: "fixture-only",
  };
  const service = (action) =>
    run(process.execPath, [path.join(checkout, "scripts/service.mjs"), action], { env, timeout: 60000 });
  await service("install");
  assert.ok(fs.existsSync(path.join(state, "loaded")), "install muss den Dienst laden");
  fs.rmSync(path.join(state, "calls"), { force: true });
  const calls = () => fs.readFileSync(path.join(state, "calls"), "utf8").trim().split("\n").length;
  return { state, service, calls };
}

test("restart wartet, bis launchd den alten Dienst ausgetragen hat, und lädt ihn im ersten Versuch neu", async (t) => {
  const { state, service, calls } = await launchdSandbox(t);
  const { stdout } = await service("restart");
  assert.match(stdout, /Neu gestartet/);
  assert.ok(fs.existsSync(path.join(state, "loaded")), "Der Dienst muss nach restart geladen sein");
  assert.equal(calls(), 1, "bootstrap darf erst nach dem Austragen und dann nur einmal laufen");
});

test("restart wiederholt bootstrap nach einmaligem Fehler 5 und lässt den Dienst nicht gestoppt", async (t) => {
  const { state, service, calls } = await launchdSandbox(t);
  fs.writeFileSync(path.join(state, "fail-once"), "");
  const { stdout } = await service("restart");
  assert.match(stdout, /Neu gestartet/);
  assert.ok(fs.existsSync(path.join(state, "loaded")), "Der Dienst muss nach restart geladen sein");
  assert.ok(calls() >= 2, "bootstrap muss erneut versucht worden sein");
});

test("restart meldet dauerhaften Fehler 5 deutlich, statt den Dienst still gestoppt zu lassen", async (t) => {
  const { state, service, calls } = await launchdSandbox(t);
  fs.writeFileSync(path.join(state, "always-fail"), "");
  const failure = await service("restart").then(
    () => null,
    (error) => error,
  );
  assert.ok(failure, "restart muss mit Fehler enden");
  assert.notEqual(failure.code, 0);
  assert.match(failure.stderr, /Bootstrap failed: 5/);
  assert.match(failure.stderr, /nicht geladen/);
  assert.ok(calls() > 1, "bootstrap muss begrenzt wiederholt worden sein");
});

test("status meldet einen gestörten Dienst mit Grund und Exit 1 statt „keine Antwort“ (#68)", async (t) => {
  const { state, service } = await launchdSandbox(t);
  const healthy = await service("status");
  assert.match(healthy.stdout, /health: {2}ok, Version fixture/);
  fs.writeFileSync(path.join(state, "stuck"), "");
  const failure = await service("status").then(
    () => null,
    (error) => error,
  );
  assert.ok(failure, "status muss bei gestörtem Dienst mit Fehler enden");
  assert.equal(failure.code, 1);
  assert.match(failure.stdout, /health: {2}gestört \(files: Dateizugriff kam nach 500 ms nicht zurück\)/);
});
