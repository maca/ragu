import {
  RaguDocumentError,
  RaguDocumentsAccess,
  canOpenSource,
  mapDocumentError,
  openSourceDocument,
} from './documents';

describe('documents access', () => {
  it('maps native SAF error codes to readable failures', () => {
    expect(mapDocumentError({code: 'RAGU_SAF_NO_FOLDER'}).code).toBe(
      'no-folder',
    );
    expect(mapDocumentError({code: 'RAGU_SAF_NOT_FOUND'}).code).toBe(
      'not-found',
    );
    expect(mapDocumentError({code: 'RAGU_SAF_NOT_A_FILE'}).code).toBe(
      'not-a-file',
    );
    expect(mapDocumentError({code: 'RAGU_SAF_OPEN_FAILED'}).code).toBe(
      'open-failed',
    );
    expect(mapDocumentError({code: 'RAGU_SAF_TREE_ERROR'}).code).toBe(
      'folder-permission',
    );
  });

  it('only opens filed document sources', () => {
    expect(canOpenSource({path: '/docs/letter.pdf', kind: 'document'})).toBe(
      true,
    );
    expect(canOpenSource({path: '/docs/letter.pdf', kind: 'attachment'})).toBe(
      true,
    );
    expect(canOpenSource({path: '/Mail/one.eml', kind: 'mail'})).toBe(false);
    expect(
      canOpenSource({
        path: '/Mail/one.eml#0/Rechnung.pdf',
        kind: 'attachment',
      }),
    ).toBe(false);
  });

  it('picks a persistent folder through the picker and native module', async () => {
    const setDocumentTree = jest.fn(async (uri: string) => ({
      uri,
      name: 'Documents',
    }));
    const pickDirectory = jest.fn(async () => ({
      uri: 'content://com.android.externalstorage.documents/tree/primary%3ADocuments',
    }));
    const access = new RaguDocumentsAccess({
      native: {setDocumentTree},
      pickDirectory,
    });

    const folder = await access.pickFolder();

    expect(pickDirectory).toHaveBeenCalledWith();
    expect(setDocumentTree).toHaveBeenCalledWith(
      'content://com.android.externalstorage.documents/tree/primary%3ADocuments',
    );
    expect(folder).toEqual({
      uri: 'content://com.android.externalstorage.documents/tree/primary%3ADocuments',
      name: 'Documents',
    });
  });

  it('treats a cancelled folder picker as no change', async () => {
    const setDocumentTree = jest.fn();
    const access = new RaguDocumentsAccess({
      native: {setDocumentTree},
      pickDirectory: async () => {
        throw new Error('cancelled');
      },
      isCanceled: error =>
        error instanceof Error && error.message === 'cancelled',
    });

    await expect(access.pickFolder()).resolves.toBeNull();
    expect(setDocumentTree).not.toHaveBeenCalled();
  });

  it('reads the persisted folder and clears it through native', async () => {
    const getDocumentTree = jest.fn(async () => ({
      uri: 'content://tree/docs',
      name: 'Docs',
    }));
    const clearDocumentTree = jest.fn(async () => true);
    const access = new RaguDocumentsAccess({
      native: {getDocumentTree, clearDocumentTree},
    });

    await expect(access.currentFolder()).resolves.toEqual({
      uri: 'content://tree/docs',
      name: 'Docs',
    });
    await access.clearFolder();
    expect(clearDocumentTree).toHaveBeenCalledTimes(1);
  });

  it('opens an indexed document through the native resolver', async () => {
    const openDocument = jest.fn(async (path: string) => ({
      path,
      relativePath: 'Impuestos/Renta.pdf',
      name: 'Renta.pdf',
      uri: 'content://tree/doc/1',
      mimeType: 'application/pdf',
    }));
    const access = new RaguDocumentsAccess({native: {openDocument}});

    await expect(access.open('/fixture/Impuestos/Renta.pdf')).resolves.toEqual(
      {
        path: '/fixture/Impuestos/Renta.pdf',
        relativePath: 'Impuestos/Renta.pdf',
        name: 'Renta.pdf',
        uri: 'content://tree/doc/1',
        mimeType: 'application/pdf',
      },
    );
  });

  it('returns an error result instead of throwing from openSourceDocument', async () => {
    const openDocument = jest.fn(async () => {
      throw new RaguDocumentError(
        'no-folder',
        'Choose the folder containing your documents first.',
      );
    });

    await expect(
      openSourceDocument(
        {path: '/docs/letter.pdf', kind: 'document'},
        {native: {openDocument}},
      ),
    ).resolves.toEqual({
      ok: false,
      code: 'no-folder',
      message: 'Choose the folder containing your documents first.',
    });
  });

  it('maps native failures from openDocument by their error code', async () => {
    const openSourceDocumentResult = await openSourceDocument(
      {path: '/docs/letter.pdf', kind: 'document'},
      {
        native: {
          openDocument: async () => {
            throw Object.assign(new Error('choose a folder'), {
              code: 'RAGU_SAF_NO_FOLDER',
            });
          },
        },
      },
    );

    expect(openSourceDocumentResult).toEqual({
      ok: false,
      code: 'no-folder',
      message: 'choose a folder',
    });
  });

  it('finds documents by filename or path with a limit', async () => {
    const findDocuments = jest.fn(async () => [
      {
        path: '/fixture/Impuestos/Renta-2024.pdf',
        relativePath: 'Impuestos/Renta-2024.pdf',
        name: 'Renta-2024.pdf',
        resolved: true,
        uri: 'content://tree/doc/1',
        mimeType: 'application/pdf',
      },
    ]);
    const access = new RaguDocumentsAccess({native: {findDocuments}});

    const matches = await access.find('Renta-2024.pdf', 5);

    expect(findDocuments).toHaveBeenCalledWith('Renta-2024.pdf', {limit: 5});
    expect(matches).toHaveLength(1);
    expect(matches[0].resolved).toBe(true);
  });
});
