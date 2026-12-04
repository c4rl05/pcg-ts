// cookWorker.ts, when registering your nodes has to wait for something.
await import("./lateNodes.js");
await import("pcg-ts/worker/browser");
export {}; // top-level await needs a module
