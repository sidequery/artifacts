import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tempDir } from "../test/fixtures";
import { keepObjectStoreOpen } from "./server";

test("short-lived store writers share the WAL without blocking checkpoints", () => {
  const project = tempDir();
  const dir = join(project, ".celld", "dev");
  const path = join(dir, "objects.sqlite3");
  try {
    mkdirSync(dir, { recursive: true });
    const setup = new Database(path, { create: true });
    try {
      setup.exec("pragma journal_mode = wal; create table objects (value integer); pragma wal_checkpoint(truncate);");
    } finally { setup.close(); }
    const original = readFileSync(path);
    const store = keepObjectStoreOpen(project);
    expect(store).toBeDefined();
    try {
      for (const value of [1, 2]) {
        const writer = new Database(path);
        try { writer.query("insert into objects values (?)").run(value); }
        finally { writer.close(); }
      }
      // Neither writer's close should have flushed its commit to the main file.
      expect(readFileSync(path)).toEqual(original);
      const check = new Database(path);
      try {
        expect(check.query("select sum(value) as total from objects").get()).toEqual({ total: 3 });
        expect(check.query("pragma wal_checkpoint(truncate)").get()).toMatchObject({ busy: 0 });
      } finally { check.close(); }
      expect(readFileSync(path)).not.toEqual(original);
    } finally { store?.close(); }
  } finally { rmSync(project, { recursive: true, force: true }); }
});

test("the host leaves a missing object store for celld to create", () => {
  const project = tempDir();
  try {
    const dir = join(project, ".celld", "dev");
    mkdirSync(dir, { recursive: true });
    expect(keepObjectStoreOpen(project)).toBeUndefined();
    expect(existsSync(join(dir, "objects.sqlite3"))).toBe(false);
  } finally { rmSync(project, { recursive: true, force: true }); }
});
