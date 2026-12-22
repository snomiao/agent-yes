import { CLIS_CONFIG } from "./clisConfig.ts";

export const SUPPORTED_CLIS = Object.keys(CLIS_CONFIG) as SUPPORTED_CLIS[];
export type SUPPORTED_CLIS = keyof typeof CLIS_CONFIG;
