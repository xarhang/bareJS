// Names that documentation fragments use without declaring them. A block that declares or imports a name
// of its own hides the one here.
declare const app: import('barejs').BareJS;

// Placeholders for the reader's own code and clients
declare const db: any;
declare const pool: any;
declare const store: import('barejs/store').BareStore;
declare const storedPasswordHash: string;
declare const paymentProvider: any;
declare const token: string;
declare const userToken: string;
declare const apiKey: string;
declare const redisClient: any;
declare const customFetch: typeof fetch;
declare const mcpAuthOptions: NonNullable<import('barejs/mcp').McpOptions['auth']>;
declare const verifyToken: typeof mcpAuthOptions.verifyToken;
declare const Database: any;
declare function verifyAccessToken(token: string): Promise<any>;
declare function verifyJwt(token: string): Promise<any>;
declare function isBlockedInRedis(id: unknown): Promise<boolean>;
declare function askHuman(call: unknown): Promise<boolean>;
declare type Database = any; // the reader's table types, or bun:sqlite's class
