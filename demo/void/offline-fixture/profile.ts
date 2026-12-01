import { defineHandler } from "void";
import { requireAuth } from "void/auth";
export const GET = defineHandler((c) => ({ email: requireAuth(c).email }));
