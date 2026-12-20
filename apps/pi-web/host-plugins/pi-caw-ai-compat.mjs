// CAW captures this physical entry for the Host and its detached workers.
import * as ai from "@earendil-works/pi-ai/compat";
import { Type as typeboxType } from "typebox";

export * from "@earendil-works/pi-ai/compat";
export const Type = "Type" in ai ? ai.Type : typeboxType;
if (typeof Type?.Object !== "function") throw new Error("The Host TypeBox schema API is unavailable");
