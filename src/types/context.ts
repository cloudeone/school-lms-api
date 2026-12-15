import type { Role, UserStatus } from '@prisma/client';

export interface AuthUser {
  id: string;
  email: string;
  fullName: string;
  role: Role;
  status: UserStatus;
  nis: string | null;
  nip: string | null;
  phone: string | null;
  avatarPath: string | null;
  classId: string | null;
  majorId: string | null;
}

export interface AppVariables {
  requestId: string;
  ipAddress: string;
  user: AuthUser;
}

export type AppContextEnv = {
  Variables: AppVariables;
};
