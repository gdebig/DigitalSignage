import type { Database } from '../db/database.js';
import type { User, Session, UserRole } from '../db/types.js';
export declare class AuthService {
    private db;
    constructor(db: Database);
    hashPassword(password: string): string;
    verifyPassword(password: string, combinedHash: string): boolean;
    generateTotpSecret(): string;
    generateTotpCode(secret: string, timestamp?: number): string;
    verifyTotp(secret: string, inputCode: string, timestamp?: number): boolean;
    createSession(user: User): {
        session: Session;
        csrfToken: string;
    };
    hasRole(userRole: UserRole, requiredRole: UserRole): boolean;
}
//# sourceMappingURL=service.d.ts.map