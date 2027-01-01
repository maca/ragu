import React, {useEffect} from 'react';
import {observer} from 'mobx-react-lite';

import {DocumentsScreen} from './DocumentsScreen';
import {raguStore} from '../../store/RaguStore';

export const DocumentsScreenConnected: React.FC = observer(() => {
  useEffect(() => {
    raguStore.refreshMetadata().catch(() => undefined);
  }, []);

  return (
    <DocumentsScreen
      service={raguStore.service}
      indexStatus={raguStore.indexStatus}
      onImportIndex={() => raguStore.importIndex()}
      embeddingModels={raguStore.modelOptions}
      chatModels={raguStore.modelOptions}
      embeddingModel={raguStore.selectedEmbeddingModelId}
      chatModel={raguStore.selectedChatModelId}
      onEmbeddingModelChange={id => raguStore.setEmbeddingModel(id)}
      onChatModelChange={id => raguStore.setChatModel(id)}
    />
  );
});
