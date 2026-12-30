import { ordersQuerySchema } from "../pos/carts";
import { z } from "zod";

const id = z.string().max(36).optional();

export const posOrdersQuerySchema = ordersQuerySchema.omit({ source: true }).extend({ branchId: id, cashPointId: id, cashierManId: id });
