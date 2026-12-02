export function npmInvocation(args) {
  const cli = process.env.npm_execpath;
  return cli
    ? { command: process.execPath, args: [cli, ...args], shell: false }
    : { command: "npm", args, shell: process.platform === "win32" };
}
