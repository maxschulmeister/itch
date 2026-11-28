import { describe, expect, it } from "vitest";
import { memoryChatStore } from "./aiChats";

describe("memoryChatStore", () => {
  it("keeps chats newest first, and a message with the same id replaces the old one", async () => {
    const store = memoryChatStore();
    const first = await store.create();
    const second = await store.create();
    await store.append(first.id, { parentId: null, message: { id: "m1", content: ["a"] } });
    await store.append(first.id, { parentId: null, message: { id: "m1", content: ["b"] } });
    await store.rename(first.id, "First");

    expect((await store.list()).map((chat) => chat.id)).toEqual([first.id, second.id]);
    expect(await store.messages(first.id)).toEqual([{ parentId: null, message: { id: "m1", content: ["b"] } }]);
    expect((await store.get(first.id)).title).toBe("First");
    await store.delete(first.id);
    expect((await store.list()).map((chat) => chat.id)).toEqual([second.id]);
  });
});
