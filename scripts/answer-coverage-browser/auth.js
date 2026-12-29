// Synthetic signed-in actor; the fixture toolbar can switch it to exercise the keyed reset.
import { fixture } from "./fixture.js";
export function useAuth() {
  const user = { id: fixture.actorId };
  return { user, session: { user, expires_at: 4102444800 }, loading: false };
}
export function AuthProvider({ children }) {
  return children;
}
