// The previous image passed every argument to celld. Keep its commands
// available for existing deployments while making host the default.
// execve leaves the selected supervisor as PID 1 for graceful shutdown.
const args = process.argv.slice(2);
const command = args[0];
if (command === "workerd") {
  process.execve("/usr/local/bin/workerd", ["workerd", ...args.slice(1)], process.env);
}
if (!command || command === "host" || command === "migrate" || command === "rollback"
    || /^--(runtime|state-dir|port|config|cluster-addr)(=|$)/.test(command)) {
  process.execve(process.execPath, ["bun", "/app/src/cli.js", "host", ...(command === "host" ? args.slice(1) : args)], process.env);
}
process.execve("/usr/local/bin/celld", ["celld", ...(command === "celld" ? args.slice(1) : args)], process.env);
