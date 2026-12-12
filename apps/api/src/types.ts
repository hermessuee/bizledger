import { UserSession, Role, MenuKey } from '@bizledger/shared';

export interface Env {
  DATABASE_URL?: string;
  JWT_SECRET?: string;
  TOTP_ENCRYPTION_KEY?: string;
  RESEND_API_KEY?: string;
  ALLOWED_ORIGIN?: string;
  EMAIL_FROM?: string;
  GST_GSP_API_URL?: string;
  GST_GSP_CLIENT_ID?: string;
  GST_GSP_CLIENT_SECRET?: string;
  GST_GSP_ENV?: 'sandbox' | 'production';
  GST_GSP_PROVIDER_NAME?: string;
}

export interface AppVariables {
  user: UserSession;
  businessId: string;
}

export type AppContext = {
  Bindings: Env;
  Variables: AppVariables;
};
