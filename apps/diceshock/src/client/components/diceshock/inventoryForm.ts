export type InventoryStatus = "available" | "unavailable" | "damaged";
export type InventoryFormStatus = InventoryStatus | "unknown";

export function isInventoryStatus(value: string): value is InventoryStatus {
  return (
    value === "available" || value === "unavailable" || value === "damaged"
  );
}

export interface InventoryFormState {
  storeId: string;
  editingId: string;
  gameId: string;
  quantity: string;
  status: InventoryFormStatus;
  search: string;
  saving: boolean;
}

export const initialInventoryForm: InventoryFormState = {
  storeId: "",
  editingId: "",
  gameId: "",
  quantity: "1",
  status: "available",
  search: "",
  saving: false,
};

export type InventoryFormAction =
  | { type: "selectStore"; storeId: string }
  | { type: "setGameId"; value: string }
  | { type: "setQuantity"; value: string }
  | { type: "setStatus"; value: InventoryFormStatus }
  | { type: "setSearch"; value: string }
  | {
      type: "editRow";
      id: string;
      gameId: string;
      quantity: number;
      status: InventoryFormStatus;
    }
  | { type: "resetForm" }
  | { type: "saveStart" }
  | { type: "saveSucceeded" }
  | { type: "saveFailed" };

function clearedForm(
  state: InventoryFormState,
  storeId = state.storeId,
): InventoryFormState {
  return {
    ...initialInventoryForm,
    storeId,
  };
}

/**
 * Form transitions are also guarded here (not only via disabled controls), so
 * a delayed save response cannot wipe edits or a store switch started later.
 */
export function inventoryFormReducer(
  state: InventoryFormState,
  action: InventoryFormAction,
): InventoryFormState {
  switch (action.type) {
    case "selectStore":
      if (state.saving || action.storeId === state.storeId) return state;
      return { ...clearedForm(state), storeId: action.storeId };
    case "setGameId":
      return state.saving ? state : { ...state, gameId: action.value };
    case "setQuantity":
      return state.saving ? state : { ...state, quantity: action.value };
    case "setStatus":
      return state.saving ? state : { ...state, status: action.value };
    case "setSearch":
      return state.saving ? state : { ...state, search: action.value };
    case "editRow":
      if (state.saving) return state;
      return {
        ...state,
        editingId: action.id,
        gameId: action.gameId,
        quantity: String(action.quantity),
        status: action.status,
      };
    case "resetForm":
      return state.saving ? state : clearedForm(state);
    case "saveStart":
      return state.saving ? state : { ...state, saving: true };
    case "saveSucceeded":
      return state.saving ? clearedForm(state) : state;
    case "saveFailed":
      return state.saving ? { ...state, saving: false } : state;
  }
}
