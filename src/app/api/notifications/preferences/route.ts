import { notificationPreferenceRequest } from "@/server/notification-preferences";

export const dynamic = "force-dynamic";

export async function GET(request: Request) {
  return notificationPreferenceRequest(request, "GET");
}

export async function PATCH(request: Request) {
  return notificationPreferenceRequest(request, "PATCH");
}
