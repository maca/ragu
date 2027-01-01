import {StyleSheet} from 'react-native';

import type {Theme} from '../../utils/types';

export const createStyles = (theme: Theme) =>
  StyleSheet.create({
    safeArea: {
      flex: 1,
      backgroundColor: theme.colors.surface,
    },
    scrollContent: {
      padding: 16,
      paddingBottom: 32,
      gap: 16,
    },
    header: {
      gap: 4,
    },
    title: {
      color: theme.colors.onSurface,
    },
    subtitle: {
      color: theme.colors.onSurfaceVariant,
    },
    card: {
      borderRadius: 12,
      backgroundColor: theme.colors.background,
    },
    cardContent: {
      gap: 8,
    },
    sectionTitle: {
      color: theme.colors.onSurface,
    },
    row: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'space-between',
      gap: 8,
    },
    rowWrap: {
      flexDirection: 'row',
      alignItems: 'center',
      flexWrap: 'wrap',
      gap: 8,
    },
    statusRow: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 8,
    },
    metadata: {
      color: theme.colors.onSurfaceVariant,
    },
    errorText: {
      color: theme.colors.error,
    },
    progressCard: {
      borderRadius: 12,
      backgroundColor: theme.colors.background,
    },
    progressRow: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 10,
    },
    progressBar: {
      marginTop: 10,
      borderRadius: 4,
    },
    answerText: {
      color: theme.colors.onSurface,
      lineHeight: 22,
    },
    sourcesHeader: {
      marginTop: 4,
      color: theme.colors.onSurfaceVariant,
    },
    sourceCard: {
      borderRadius: 12,
      backgroundColor: theme.colors.background,
      borderWidth: 1,
      borderColor: theme.colors.outlineVariant,
      overflow: 'hidden',
    },
    sourceHeader: {
      padding: 12,
      gap: 6,
    },
    sourceTopRow: {
      flexDirection: 'row',
      alignItems: 'center',
      flexWrap: 'wrap',
      gap: 8,
    },
    kindBadge: {
      borderRadius: 6,
      paddingHorizontal: 6,
      paddingVertical: 2,
      backgroundColor: theme.colors.secondaryContainer,
    },
    kindBadgeText: {
      color: theme.colors.onSecondaryContainer,
      fontSize: 12,
    },
    sourceMeta: {
      color: theme.colors.onSurfaceVariant,
      fontSize: 12,
    },
    sourceTitle: {
      color: theme.colors.onSurface,
    },
    sourceSubtitle: {
      color: theme.colors.onSurfaceVariant,
      fontSize: 12,
    },
    sourceToggle: {
      color: theme.colors.primary,
      fontSize: 12,
    },
    sourceDetails: {
      borderTopWidth: 1,
      borderTopColor: theme.colors.outlineVariant,
      padding: 12,
      gap: 6,
    },
    sourceText: {
      color: theme.colors.onSurface,
      lineHeight: 20,
    },
    selector: {
      gap: 6,
    },
    selectorButton: {
      justifyContent: 'space-between',
    },
    selectorLabel: {
      color: theme.colors.onSurface,
    },
    selectorOptions: {
      borderWidth: 1,
      borderColor: theme.colors.outlineVariant,
      borderRadius: 8,
      overflow: 'hidden',
    },
    selectorOption: {
      paddingHorizontal: 12,
      paddingVertical: 10,
      gap: 2,
      backgroundColor: theme.colors.surface,
    },
    selectorOptionSelected: {
      backgroundColor: theme.colors.secondaryContainer,
    },
    selectorOptionLabel: {
      color: theme.colors.onSurface,
    },
    selectorOptionDetail: {
      color: theme.colors.onSurfaceVariant,
      fontSize: 12,
    },
    input: {
      backgroundColor: theme.colors.background,
    },
    helperText: {
      color: theme.colors.onSurfaceVariant,
      fontSize: 12,
    },
  });
