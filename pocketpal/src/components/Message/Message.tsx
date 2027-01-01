import * as React from 'react';
import {
  AccessibilityActionEvent,
  Animated,
  Keyboard,
  type HostInstance,
  Pressable,
  Text,
  View,
} from 'react-native';

import {oneOf} from '@flyerhq/react-native-link-preview';
import {observer} from 'mobx-react';
import ReactNativeHapticFeedback from 'react-native-haptic-feedback';

import {useTheme, useTouchLongPress} from '../../hooks';

import styles, {turnBlockStyles} from './styles';
import {
  AssistantTurnFooter,
  Avatar,
  StatusIcon,
  FileMessage,
  ImageMessage,
  ReasoningBlock,
  TalentSurface,
  TextMessage,
  TextMessageTopLevelProps,
} from '..';

import {MessageType, PressPointEvent} from '../../utils/types';
import {
  excludeDerivedMessageProps,
  L10nContext,
  UserContext,
} from '../../utils';
import {markdownToPlainText} from '../MarkdownView/markdownToPlainText';
import {openAtPressPoint} from '../../utils/pressPoint';
import {visibleStepContent} from '../../utils/chat';
import {
  canOpenSource,
  documentsAccess,
  openSourceDocument,
} from '../../services/ragu/documents';

const hapticOptions = {
  enableVibrateFallback: true,
  ignoreAndroidSystemSettings: false,
};

const isKeyboardHidden = () => !Keyboard.isVisible();

interface RaguSourceMetadata {
  citation?: number;
  path: string;
  kind?: 'document' | 'attachment' | 'mail';
  page?: number;
  snippet?: string;
}

const RaguSourceChips: React.FC<{sources: RaguSourceMetadata[]}> = ({
  sources,
}) => {
  const theme = useTheme();
  const [expanded, setExpanded] = React.useState<number | null>(null);
  const [opening, setOpening] = React.useState<number | null>(null);
  const [openError, setOpenError] = React.useState<{
    index: number;
    message: string;
  } | null>(null);

  const handleOpen = React.useCallback(
    async (source: RaguSourceMetadata, index: number) => {
      setOpening(index);
      setOpenError(null);
      let result = await openSourceDocument({
        path: source.path,
        kind: source.kind,
      });
      if (!result.ok && result.code === 'no-folder') {
        try {
          const folder = await documentsAccess.pickFolder();
          if (folder) {
            result = await openSourceDocument({
              path: source.path,
              kind: source.kind,
            });
          }
        } catch (error) {
          result = {
            ok: false,
            code: 'folder-permission',
            message:
              error instanceof Error
                ? error.message
                : 'Could not select a document folder.',
          };
        }
      }
      setOpening(current => (current === index ? null : current));
      if (!result.ok) {
        setOpenError({
          index,
          message: result.message ?? 'Could not open this document.',
        });
      }
    },
    [],
  );

  return (
    <View style={{marginTop: 8, width: '100%'}} testID="ragu-sources">
      <View style={{flexDirection: 'row', flexWrap: 'wrap', gap: 6}}>
        {sources.map((source, index) => {
          const filename = source.path.split('/').pop() || source.path;
          const label = `[${source.citation ?? index + 1}] ${filename}${
            source.page ? ` · p.${source.page}` : ''
          }`;
          const openable = canOpenSource({
            path: source.path,
            kind: source.kind,
          });
          return (
            <View
              key={`${source.path}-${source.page ?? 0}-${index}`}
              style={{flexDirection: 'row', alignItems: 'center', gap: 4}}>
              <Pressable
                testID={`ragu-source-${index}`}
                accessibilityRole="button"
                onPress={() =>
                  setExpanded(previous => (previous === index ? null : index))
                }
                style={{
                  borderWidth: 1,
                  borderColor: theme.colors.outline,
                  borderRadius: 14,
                  paddingHorizontal: 8,
                  paddingVertical: 4,
                }}>
                <Text style={{fontSize: 11, color: theme.colors.primary}}>
                  {label}
                </Text>
              </Pressable>
              <Pressable
                testID={`ragu-source-open-${index}`}
                accessibilityRole="button"
                accessibilityLabel={`Open ${filename}`}
                accessibilityState={{disabled: !openable, busy: opening === index}}
                disabled={!openable || opening === index}
                onPress={() => {
                  void handleOpen(source, index);
                }}
                style={{
                  borderWidth: 1,
                  borderColor: openable
                    ? theme.colors.primary
                    : theme.colors.outline,
                  borderRadius: 14,
                  paddingHorizontal: 8,
                  paddingVertical: 4,
                  opacity: openable ? 1 : 0.5,
                }}>
                <Text
                  style={{
                    fontSize: 11,
                    color: openable
                      ? theme.colors.primary
                      : theme.colors.onSurfaceVariant,
                  }}>
                  {opening === index ? 'Opening…' : 'Open'}
                </Text>
              </Pressable>
            </View>
          );
        })}
      </View>
      {expanded !== null && sources[expanded]?.snippet ? (
        <Text
          testID="ragu-source-snippet"
          style={{
            fontSize: 12,
            color: theme.colors.onSurfaceVariant,
            marginTop: 6,
          }}
          numberOfLines={6}>
          {sources[expanded].snippet}
        </Text>
      ) : null}
      {openError ? (
        <Text
          testID="ragu-source-open-error"
          style={{fontSize: 12, color: theme.colors.error, marginTop: 6}}>
          {openError.message}
        </Text>
      ) : null}
    </View>
  );
};

export interface MessageTopLevelProps extends TextMessageTopLevelProps {
  isActiveRun?: boolean;
  /**
   * Active-run pending talent names (from `agentUiState.pendingTalentNames`).
   * Only consulted when `isActiveRun` is true.
   */
  activeRunPendingTalentNames?: string[];
  /**
   * True if the active run is currently in `generating_tool_call`
   * status. Used by TalentSurface as a final fallback for the generic
   * "preparing tool" copy.
   */
  isGeneratingToolCall?: boolean;
  /** Opens the row's message menu */
  onMessageMenuPress?: (
    message: MessageType.Any,
    event: PressPointEvent,
  ) => void;
  /** Called when user taps on any message */
  onMessagePress?: (message: MessageType.Any, event?: any) => void;
  /** Customize the default bubble using this function. `child` is a content
   * you should render inside your bubble, `message` is a current message
   * (contains `author` inside) and `nextMessageInGroup` allows you to see
   * if the message is a part of a group (messages are grouped when written
   * in quick succession by the same author) */
  renderBubble?: (payload: {
    child: React.ReactNode;
    message: MessageType.Any;
    nextMessageInGroup: boolean;
  }) => React.ReactNode;
  /** Render a custom message inside predefined bubble */
  renderCustomMessage?: (
    message: MessageType.Custom,
    messageWidth: number,
  ) => React.ReactNode;
  /** Render a file message inside predefined bubble */
  renderFileMessage?: (
    message: MessageType.File,
    messageWidth: number,
  ) => React.ReactNode;
  /** Render an image message inside predefined bubble */
  renderImageMessage?: (
    message: MessageType.Image,
    messageWidth: number,
  ) => React.ReactNode;
  /** Render a text message inside predefined bubble */
  renderTextMessage?: (
    message: MessageType.Text,
    messageWidth: number,
    showName: boolean,
  ) => React.ReactNode;
  /** Show user avatars for received messages. Useful for a group chat. */
  showUserAvatars?: boolean;
}

export interface MessageProps extends MessageTopLevelProps {
  enableAnimation?: boolean;
  message: MessageType.DerivedAny;
  messageWidth: number;
  roundBorder: boolean;
  showAvatar: boolean;
  showName: boolean;
  showStatus: boolean;
}

/** Base component for all message types in the chat. Sets maximum width
 * for a nice look on larger screens.
 *
 * `observer` is required (not `React.memo`): per-token streaming mutates
 * `turn.steps[lastIdx]` to a new object while the AssistantTurn message
 * reference stays stable, so a shallow-prop memo would skip every token
 * update. `observer` also provides shallow-prop comparison. */
export const Message = observer(
  ({
    enableAnimation,
    isActiveRun,
    message,
    messageWidth,
    onMessageMenuPress,
    onMessagePress,
    onPreviewDataFetched,
    renderBubble,
    renderCustomMessage,
    renderFileMessage,
    renderImageMessage,
    renderTextMessage,
    roundBorder,
    showAvatar,
    showName,
    showStatus,
    showUserAvatars,
    usePreviewData,
  }: MessageProps) => {
    const user = React.useContext(UserContext);
    const l10n = React.useContext(L10nContext);
    const theme = useTheme();

    const currentUserIsAuthor =
      message.type !== 'dateHeader' && user?.id === message.author.id;

    const openUserMenu = React.useCallback(
      (event: PressPointEvent) => {
        if (message.type === 'dateHeader') {
          return;
        }
        ReactNativeHapticFeedback.trigger('impactLight', hapticOptions);
        onMessageMenuPress?.(excludeDerivedMessageProps(message), event);
      },
      [message, onMessageMenuPress],
    );

    const scale = React.useRef(new Animated.Value(1)).current;
    const springScale = React.useCallback(
      (toValue: number) =>
        Animated.spring(scale, {
          toValue,
          friction: 8,
          tension: 100,
          useNativeDriver: true,
        }).start(),
      [scale],
    );
    const pressIn = React.useCallback(() => springScale(1.01), [springScale]);
    const pressOut = React.useCallback(() => springScale(1), [springScale]);
    const userRowTouches = useTouchLongPress({
      onLongPress: openUserMenu,
      canStart: isKeyboardHidden,
      onPressIn: pressIn,
      onPressOut: pressOut,
    });

    const userText =
      currentUserIsAuthor && message.type === 'text' ? message.text : undefined;
    const userRowLabel = React.useMemo(
      () =>
        userText === undefined ? undefined : markdownToPlainText(userText),
      [userText],
    );

    const userRowActions = React.useMemo(
      () => [
        {
          name: 'longpress',
          label: l10n.components.messageMenuButton.openMenuAction,
        },
      ],
      [l10n],
    );
    const userRow = React.useRef<HostInstance>(null);
    const handleUserRowAction = React.useCallback(
      ({nativeEvent}: AccessibilityActionEvent) => {
        if (nativeEvent.actionName !== 'longpress') {
          return;
        }
        openAtPressPoint(undefined, userRow.current, openUserMenu);
      },
      [openUserMenu],
    );

    const {container, contentContainer, dateHeader, pressable} = styles({
      currentUserIsAuthor,
      message,
      messageWidth,
      roundBorder,
      theme,
    });

    if (message.type === 'dateHeader') {
      return (
        <View style={dateHeader}>
          <Text
            style={[
              theme.fonts.dateDividerTextStyle,
              {color: theme.colors.onSurface},
            ]}>
            {message.text}
          </Text>
        </View>
      );
    }

    const isUserTextRow = currentUserIsAuthor && message.type === 'text';

    const renderBubbleContainer = () => {
      const child = renderMessage();

      return oneOf(
        renderBubble,
        <View style={contentContainer} testID="ContentContainer">
          {child}
        </View>,
      )({
        child,
        message: excludeDerivedMessageProps(message),
        nextMessageInGroup: roundBorder,
      });
    };

    const renderMessage = () => {
      switch (message.type) {
        case 'custom':
          return (
            renderCustomMessage?.(
              // It's okay to cast here since we checked message type above
              // type-coverage:ignore-next-line
              excludeDerivedMessageProps(message) as MessageType.Custom,
              messageWidth,
            ) ?? null
          );
        case 'file':
          return oneOf(renderFileMessage, <FileMessage message={message} />)(
            // type-coverage:ignore-next-line
            excludeDerivedMessageProps(message) as MessageType.File,
            messageWidth,
          );
        case 'image':
          return oneOf(
            renderImageMessage,
            <ImageMessage
              {...{
                message,
                messageWidth,
              }}
            />,
          )(
            // type-coverage:ignore-next-line
            excludeDerivedMessageProps(message) as MessageType.Image,
            messageWidth,
          );
        case 'text':
          return oneOf(
            renderTextMessage,
            <TextMessage
              {...{
                enableAnimation,
                message,
                messageWidth,
                onPreviewDataFetched,
                showName,
                usePreviewData,
              }}
            />,
          )(
            // type-coverage:ignore-next-line
            excludeDerivedMessageProps(message) as MessageType.Text,
            messageWidth,
            showName,
          );
        default:
          return null;
      }
    };

    /**
     * AssistantTurn renderer (Option B): emit N visual blocks within
     * ONE FlatList row. For each step, render a text bubble fragment
     * (only when content is present) followed by a TalentSurface
     * fragment (only when toolCalls are present).
     */
    const renderAssistantTurn = () => {
      const turn = message as MessageType.DerivedAssistantTurn;
      const steps = turn.steps ?? [];
      const blocks: React.ReactNode[] = [];
      // `isFirstBlock` drives the inter-block spacer (no top margin on
      // the first block). `nameShown` tracks whether the author header
      // has already been rendered — reasoning blocks never render the
      // header (they're metadata, not chat posts), so the showName
      // slot passes through to the first content/talent block.
      let isFirstBlock = true;
      let nameShown = false;

      // Wraps a single TextMessage step fragment in the chat-bubble
      // shell (contentContainer / renderBubble) plus the turn-block
      // spacer. Used for content blocks only — reasoning has its own
      // wrapper via `wrapReasoningBlock` because it's not a bubble.
      const wrapTextBlock = (
        keySuffix: string,
        stepFragment: (typeof steps)[number],
      ) => {
        const showNameForBlock = showName && !nameShown;
        const child = (
          <TextMessage
            enableAnimation={enableAnimation}
            message={turn}
            messageWidth={messageWidth}
            onPreviewDataFetched={onPreviewDataFetched}
            showName={showNameForBlock}
            usePreviewData={usePreviewData}
            step={stepFragment}
          />
        );
        const wrapped = oneOf(
          renderBubble,
          <View
            style={[
              contentContainer,
              !isFirstBlock && turnBlockStyles.blockSpacer,
            ]}
            testID="ContentContainer">
            {child}
          </View>,
        )({
          child,
          message: excludeDerivedMessageProps(message),
          nextMessageInGroup: roundBorder,
        });
        if (showNameForBlock) {
          nameShown = true;
        }
        return (
          <View
            key={keySuffix}
            style={!isFirstBlock ? turnBlockStyles.blockSpacer : undefined}>
            {wrapped}
          </View>
        );
      };

      // Reasoning is metadata, not a chat bubble — it skips the
      // contentContainer / renderBubble shell entirely, so the
      // collapsed text-only row (and partial card) sit directly on
      // the chat surface with no bubble background or insets fighting
      // them. The author header is intentionally not shown here:
      // it belongs to the first true content block.
      const wrapReasoningBlock = (
        keySuffix: string,
        text: string,
        autoCollapse: boolean,
      ) => (
        <View
          key={keySuffix}
          style={!isFirstBlock ? turnBlockStyles.blockSpacer : undefined}
          testID="ContentContainer-reasoning">
          <ReasoningBlock
            text={text}
            maxWidth={messageWidth}
            autoCollapse={autoCollapse}
          />
        </View>
      );

      steps.forEach((step, stepIdx) => {
        // Reasoning and content render as separate blocks, reasoning
        // first (matches model emission order). Each block is skipped
        // when its source field is empty so a step with content-only or
        // reasoning-only renders exactly one block (no phantom layout).
        const hasReasoning =
          step.reasoningContent !== undefined &&
          step.reasoningContent.length > 0;
        const hasContent = visibleStepContent(step).length > 0;

        if (hasReasoning) {
          // Auto-collapse the reasoning bubble once content has begun
          // streaming or the step has finalized. While only reasoning
          // is streaming, the bubble stays expanded so the user sees
          // thoughts live.
          const autoCollapseReasoning = hasContent || step.partial === false;
          blocks.push(
            wrapReasoningBlock(
              `step-${stepIdx}-reasoning`,
              step.reasoningContent as string,
              autoCollapseReasoning,
            ),
          );
          isFirstBlock = false;
        }

        if (hasContent) {
          blocks.push(wrapTextBlock(`step-${stepIdx}-text`, step));
          isFirstBlock = false;
        }

        // Talent surface — outside the bubble, with its own visual
        // container (e.g. HtmlPreviewBubble). Renders one block per call
        // in step.toolCalls (in array order). The ChatView-owned
        // PendingIndicator covers the in-flight window before outcomes
        // land — no per-call pending UI here.
        if (step.toolCalls && step.toolCalls.length > 0) {
          blocks.push(
            <View
              key={`step-${stepIdx}-talent`}
              style={!isFirstBlock ? turnBlockStyles.blockSpacer : undefined}>
              <TalentSurface step={step} />
            </View>,
          );
          isFirstBlock = false;
        }
      });

      return blocks;
    };

    // AssistantTurnFooter is attached in the outer JSX (not inside
    // renderMessage) so each assistant row gets exactly one footer
    // regardless of step count.
    const showAssistantFooter =
      !currentUserIsAuthor &&
      (message.type === 'assistant_turn' || message.type === 'text');
    const openMenu = (event: PressPointEvent) =>
      onMessageMenuPress?.(excludeDerivedMessageProps(message), event);
    const assistantFooter = showAssistantFooter && (
      <AssistantTurnFooter
        message={message}
        isActiveRun={isActiveRun}
        onMenuPress={openMenu}
      />
    );
    // HtmlPreviewBubble's WebView has no intrinsic width. Force the
    // wrapper to `messageWidth` so it has a budget to stretch into;
    // text-only siblings still wrap to their natural width via
    // MarkdownView's own `maxWidth` cap.
    const innerContent =
      message.type === 'assistant_turn' ? (
        <View style={{width: messageWidth}}>
          {renderAssistantTurn()}
          {Array.isArray(message.metadata?.raguSources) &&
          message.metadata.raguSources.length > 0 ? (
            <RaguSourceChips sources={message.metadata.raguSources} />
          ) : null}
          {assistantFooter}
        </View>
      ) : (
        <>
          {renderBubbleContainer()}
          {assistantFooter}
        </>
      );
    const isTextRow =
      message.type === 'text' || message.type === 'assistant_turn';

    return (
      <View style={container}>
        <Avatar
          {...{
            author: message.author,
            currentUserIsAuthor,
            showAvatar,
            showUserAvatars,
            theme,
          }}
        />
        {isUserTextRow ? (
          <Animated.View
            ref={userRow}
            accessible
            accessibilityLabel={userRowLabel}
            accessibilityActions={userRowActions}
            onAccessibilityAction={handleUserRowAction}
            style={[pressable, {transform: [{scale}]}]}
            {...userRowTouches}>
            {innerContent}
          </Animated.View>
        ) : isTextRow ? (
          <View style={pressable}>{innerContent}</View>
        ) : (
          <Pressable
            onPress={event => {
              onMessagePress?.(excludeDerivedMessageProps(message), event);
            }}
            style={pressable}>
            {innerContent}
          </Pressable>
        )}
        <StatusIcon
          {...{
            currentUserIsAuthor,
            showStatus,
            status: message.status,
            theme,
          }}
        />
      </View>
    );
  },
);
