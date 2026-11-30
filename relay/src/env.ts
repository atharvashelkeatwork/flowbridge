import type { Room } from "./room";
import type { Directory } from "./directory";

export interface Env {
  ROOM: DurableObjectNamespace<Room>;
  DIRECTORY: DurableObjectNamespace<Directory>;
  ASSETS: Fetcher;
  REGISTRATION_KEY: string;
}
