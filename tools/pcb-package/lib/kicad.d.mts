export interface Part { ref: string; value: string; fp: string; side: "F" | "B"; x: number; y: number; rot: number; dnp?: true }
export function parseSexpr(text: string): unknown[];
export function arcExtent(s: number[], m: number[], e: number[]): number[][];
export function readBoard(path: string): { parts: Part[]; edge: [number, number, number, number] | null };
