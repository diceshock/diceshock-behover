import { describe, expect, it } from "vitest";
import {
  initialInventoryForm,
  inventoryFormReducer,
  isInventoryStatus,
} from "@/client/components/diceshock/inventoryForm";

function editForm(
  state: ReturnType<typeof inventoryFormReducer>,
  overrides: Partial<Parameters<typeof inventoryFormReducer>[0]> = {},
) {
  return {
    ...state,
    editingId: "inv-1",
    gameId: "g1",
    quantity: "2",
    status: "available" as const,
    ...overrides,
  };
}

describe("dashboard inventory form state", () => {
  it("resets the edit form and pending search when switching stores", () => {
    let state = inventoryFormReducer(initialInventoryForm, {
      type: "selectStore",
      storeId: "store-a",
    });
    state = inventoryFormReducer(editForm(state, { search: "catan" }), {
      type: "setQuantity",
      value: "9",
    });
    state = inventoryFormReducer(state, {
      type: "selectStore",
      storeId: "store-b",
    });
    expect(state).toEqual({
      storeId: "store-b",
      editingId: "",
      gameId: "",
      quantity: "1",
      status: "available",
      search: "",
      saving: false,
    });
  });

  it("ignores store switches, row edits and field edits while a delayed save is in flight", async () => {
    let state = inventoryFormReducer(initialInventoryForm, {
      type: "selectStore",
      storeId: "store-a",
    });
    state = editForm(state, { quantity: "2", search: "catan" });
    state = inventoryFormReducer(state, { type: "saveStart" });
    expect(state.saving).toBe(true);

    let resolveSave = () => {};
    const pending = new Promise<void>((resolve) => {
      resolveSave = resolve;
    });
    const completion = pending.then(() => {
      state = inventoryFormReducer(state, { type: "saveSucceeded" });
    });

    // A user cannot replace the store, edit rows or type a new draft while the
    // save request is unresolved; the delayed success resets the old form only.
    state = inventoryFormReducer(state, {
      type: "selectStore",
      storeId: "store-b",
    });
    state = inventoryFormReducer(state, { type: "editRow", id: "inv-2", gameId: "g2", quantity: 4, status: "damaged" });
    state = inventoryFormReducer(state, { type: "setSearch", value: "new draft" });
    state = inventoryFormReducer(state, { type: "setGameId", value: "g3" });
    expect(state).toMatchObject({
      storeId: "store-a",
      editingId: "inv-1",
      search: "catan",
      saving: true,
    });

    resolveSave();
    await completion;
    expect(state).toEqual({
      storeId: "store-a",
      editingId: "",
      gameId: "",
      quantity: "1",
      status: "available",
      search: "",
      saving: false,
    });
  });

  it("keeps the current draft after a failed save and unlocks the form", () => {
    let state = inventoryFormReducer(initialInventoryForm, {
      type: "selectStore",
      storeId: "store-a",
    });
    state = editForm(state, { quantity: "7" });
    state = inventoryFormReducer(state, { type: "saveStart" });
    state = inventoryFormReducer(state, { type: "saveFailed" });
    expect(state).toMatchObject({
      storeId: "store-a",
      editingId: "inv-1",
      gameId: "g1",
      quantity: "7",
      saving: false,
    });
  });

  it("treats an unknown status as abnormal until the admin selects a legal value", () => {
    expect(isInventoryStatus("unknown")).toBe(false);
    let state = inventoryFormReducer(initialInventoryForm, {
      type: "selectStore",
      storeId: "store-a",
    });
    state = inventoryFormReducer(state, {
      type: "editRow",
      id: "inv-1",
      gameId: "g1",
      quantity: 2,
      status: "unknown",
    });
    expect(state.status).toBe("unknown");
    state = inventoryFormReducer(state, {
      type: "setStatus",
      value: "unavailable",
    });
    expect(isInventoryStatus(state.status)).toBe(true);
    state = inventoryFormReducer(state, { type: "saveStart" });
    state = inventoryFormReducer(state, { type: "saveSucceeded" });
    expect(state).toMatchObject({
      storeId: "store-a",
      status: "available",
      saving: false,
    });
  });
});
