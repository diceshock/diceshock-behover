import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const source = readFileSync(
  new URL(
    "../../../../src/apps/routers/dash/inventory.tsx",
    import.meta.url,
  ),
  "utf8",
);

describe("dashboard inventory store switch guards", () => {
  it("resets the edit form when switching stores", () => {
    expect(source).toContain("function resetForm()");
    expect(source).toMatch(
      /onChange=\{\(event\) => \{\s*if \(saving\) return;\s*if \(event\.target\.value === effectiveStore\) return;[\s\S]*?resetForm\(\);\s*setStoreId\(event\.target\.value\);/,
    );
  });

  it("prevents store switching and duplicate saves while a save request is in flight", () => {
    expect(source).toContain("const [saving, setSaving] = useState(false);");
    expect(source).toContain("if (saving) return;");
    expect(source).toContain("disabled={saving}");
    expect(source).toContain("finally {\n      setSaving(false);");
    expect(source).toContain('{saving ? "保存中…" : editingId ? "保存修改" : "添加库存"}');
  });
});
