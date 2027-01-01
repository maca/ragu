export const mockRaguStore = {
  chatStage: null as string | null,
  isChatRagEnabled: jest.fn(() => false),
  setChatRagEnabled: jest.fn(),
  promoteNewChatRag: jest.fn(),
  setChatStage: jest.fn((stage: string | null) => {
    mockRaguStore.chatStage = stage;
  }),
  retrieveForChat: jest.fn(async () => []),
};
