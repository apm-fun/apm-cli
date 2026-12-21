export const ORDER_OPS = {
  orderPlace: "placeCellOrder",
  orderCancel: "cancelCellOrder",
  orderStatus: "getCellOrderStatus",
  hlOrderPlace: "placeHLOrder",
  hlOrderCancel: "cancelHLOrder",
  hlOrderStatus: "getHLOrderStatus",
} as const;

export function orderRoute(chain: string) {
  if (chain === "hyperliquid") {
    return {
      place: ORDER_OPS.hlOrderPlace,
      cancel: ORDER_OPS.hlOrderCancel,
      status: ORDER_OPS.hlOrderStatus,
    };
  }
  return {
    place: ORDER_OPS.orderPlace,
    cancel: ORDER_OPS.orderCancel,
    status: ORDER_OPS.orderStatus,
    path: { chain },
  };
}
