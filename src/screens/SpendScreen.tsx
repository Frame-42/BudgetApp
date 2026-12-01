import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { LayoutAnimation, Pressable, ScrollView, SectionList, StyleSheet, View } from 'react-native';
import { Amount, Card, Eyebrow, FieldSurface, HeroCard, T, TextField } from '../components/primitives';
import { Chip } from '../components/CategoryChips';
import { SearchIcon } from '../components/Icons';
import { TransactionRow } from '../components/TransactionRow';
import { SpendItemSheet } from '../components/SpendItemSheet';
import { MonthPickerSheet } from '../components/MonthPickerSheet';
import { Choice, MonthStepper, monthLabel, usePillStyles } from '../components/MonthStepper';
import { tapSelect } from '../haptics';
import type { SplitTarget } from '../db/split';
import type { TransactionItem } from '../queries/transactions';
import type { Period, TransactionFeed } from '../state/useTransactionFeed';
import { figure } from '../format';
import { startOfMonth } from '../time';
import { GUTTER, makeStyles, radius, useTheme } from '../theme';

/** The same 280ms ease the tab bar uses, so the pill's morph matches the app. */
const morph = () =>
  LayoutAnimation.configureNext({
    duration: 280,
    create: { type: 'easeInEaseOut', property: 'opacity' },
    update: { type: 'easeInEaseOut' },
    delete: { type: 'easeInEaseOut', property: 'opacity' },
  });

/** 'SEP 2026' / 'LAST 6 MONTHS' / 'ALL TIME' — whatever the list is scoped to. */
const periodLabel = (period: Period) => {
  if (period.kind === 'all') return 'All time';
  if (period.kind === 'range') return period.label;
  return monthLabel(period.start);
};

/** 02 — Spend: every transaction, and the ways to find one. */
export function SpendScreen({
  feed,
  contentInset,
  onEdit,
  onDelete,
  onStopRecurring,
}: {
  feed: TransactionFeed;
  contentInset: { top: number; bottom: number };
  /** Hands the row to the Add screen, where it is edited. */
  onEdit: (item: TransactionItem) => void;
  onDelete: (target: SplitTarget) => void;
  onStopRecurring: (id: string) => void;
}) {
  const styles = useStyles();
  const pillStyles = usePillStyles();
  const { color, fg } = useTheme();
  /* Which row is being acted on: transient overlay state, so it stays local. */
  const [selected, setSelected] = useState<TransactionItem | null>(null);
  const open = useCallback((item: TransactionItem) => setSelected(item), []);
  /* The period pill has two shapes: the stepper, and the choices it opens onto. */
  const [expanded, setExpanded] = useState(false);
  const [picking, setPicking] = useState(false);

  const collapse = () => {
    morph();
    setExpanded(false);
  };

  /* Landing halfway down a list you never scrolled is the one way a hand-off
     from Trends reads as broken, so an outside aim goes back to the top. */
  const listRef =
    useRef<SectionList<TransactionItem, { key: string; title: string; year: string | null }>>(null);
  useEffect(() => {
    if (!feed.focusToken) return;
    listRef.current?.getScrollResponder()?.scrollTo({ y: 0, animated: false });
  }, [feed.focusToken]);

  const { filter, page, period, filtered } = feed;
  /* Day headers carry no year ('Mon 3 Nov'), which a month or a span already
     implies. All time doesn't, so there the first day of each year gets one. */
  const sections = useMemo(() => {
    let lastYear: number | null = null;
    return page.groups.map((group) => {
      const at = new Date(Number(group.key)).getFullYear();
      const year = period.kind === 'all' && at !== lastYear ? String(at) : null;
      lastYear = at;
      return { key: group.key, title: group.title, year, data: group.items };
    });
  }, [page.groups, period.kind]);

  const heading = filtered
    ? 'Matching spend'
    : period.kind === 'all'
      ? 'Spent, all time'
      : period.kind === 'range'
        ? `Spent in the ${period.label.toLowerCase()}`
        : period.start === startOfMonth(Date.now())
          ? 'Spent so far'
          : `Spent in ${new Date(period.start).toLocaleString('en-US', { month: 'long' })}`;

  const header = (
    <View style={styles.head}>
      <View style={styles.header}>
        <View style={{ gap: 5, display: expanded ? 'none' : 'flex' }}>
          {/* The stepper alongside already names the period, so this counts
              the match instead — the one figure that moves as you filter. */}
          <Eyebrow size={10}>
            {page.matchCount === 1 ? '1 transaction' : `${page.matchCount} transactions`}
          </Eyebrow>
          <T size={19} lineHeight={21} tracking={-0.01}>
            Spend
          </T>
        </View>
        <View style={[pillStyles.pill, expanded && pillStyles.open]}>
          {expanded ? (
            <>
              <Choice label="Cancel" alpha={0.38} onPress={collapse} />
              <Choice
                label="Pick month"
                onPress={() => {
                  collapse();
                  setPicking(true);
                }}
              />
              <Choice
                label="All time"
                on={period.kind === 'all'}
                onPress={() => {
                  collapse();
                  feed.setAllTime();
                }}
              />
            </>
          ) : (
            <MonthStepper
              label={periodLabel(period)}
              month={period.kind === 'month' ? period.start : null}
              canStepBack={feed.canStepBack}
              canStepForward={feed.canStepForward}
              onStep={feed.stepMonth}
              onPress={() => {
                tapSelect();
                morph();
                setExpanded(true);
              }}
            />
          )}
        </View>
      </View>

      <HeroCard style={styles.hero}>
        <View style={{ gap: 8 }}>
          <Eyebrow alpha={0.36}>{heading}</Eyebrow>
          <Amount value={figure(page.totalCents)} size={40} symbolSize={20} />
        </View>
        <View style={styles.heroMeta}>
          {page.transactionCount ? (
            <>
              <T size={11.5} alpha={0.4}>
                {page.transactionCount} transactions
              </T>
              <T size={11.5} alpha={0.4}>
                avg {figure(page.averageCents)} €
              </T>
            </>
          ) : (
            <T size={11.5} alpha={0.4}>
              {filtered ? 'No spending matches' : 'Nothing spent yet'}
            </T>
          )}
        </View>
      </HeroCard>

      <FieldSurface style={styles.search}>
        <SearchIcon color={fg(0.32)} size={15} />
        <TextField
          value={feed.searchText}
          onChangeText={feed.setSearch}
          placeholder="Search transactions"
          size={13}
          returnKeyType="search"
          autoCorrect={false}
          autoCapitalize="none"
          clearButtonMode="while-editing"
          style={styles.searchInput}
        />
      </FieldSurface>

      {categoriesRow(feed, styles)}
    </View>
  );

  return (
    <View style={styles.screen}>
      <SectionList
        ref={listRef}
        sections={sections}
        keyExtractor={(item) => item.id}
        ListHeaderComponent={header}
        renderSectionHeader={({ section }) => (
          <>
            {section.year ? (
              <T size={17} lineHeight={20} alpha={0.72} tracking={-0.01} style={styles.yearHead}>
                {section.year}
              </T>
            ) : null}
            <Eyebrow alpha={0.3} style={[styles.dayHead, section.year ? styles.dayUnderYear : null]}>
              {section.title}
            </Eyebrow>
          </>
        )}
        renderItem={({ item, index, section }) => (
          <TransactionRow item={item} ruled={index < section.data.length - 1} onPress={open} />
        )}
        ListEmptyComponent={
          feed.loading ? null : (
            <Card quiet style={styles.empty}>
              <T size={13} alpha={0.6}>
                {filtered ? 'No transactions match' : 'No transactions in this period'}
              </T>
              {filtered ? (
                <Pressable
                  accessibilityRole="button"
                  onPress={() => {
                    tapSelect();
                    feed.clearFilters();
                  }}
                >
                  <T size={12.5} style={{ color: color.accentBright }}>
                    Clear filters
                  </T>
                </Pressable>
              ) : null}
            </Card>
          )
        }
        ListFooterComponent={
          page.hasMore ? (
            <Eyebrow alpha={0.24} style={styles.footer}>
              Loading more
            </Eyebrow>
          ) : null
        }
        onEndReached={feed.loadMore}
        onEndReachedThreshold={0.4}
        stickySectionHeadersEnabled={false}
        showsVerticalScrollIndicator={false}
        keyboardShouldPersistTaps="handled"
        keyboardDismissMode="on-drag"
        contentContainerStyle={{
          paddingHorizontal: 4,
          paddingTop: contentInset.top,
          paddingBottom: contentInset.bottom,
        }}
      />

      {picking ? (
        <MonthPickerSheet
          monthStart={period.kind === 'month' ? period.start : null}
          monthsWithData={feed.monthsWithData}
          onPick={feed.pickMonth}
          onClose={() => setPicking(false)}
        />
      ) : null}

      <SpendItemSheet
        item={selected}
        onClose={() => setSelected(null)}
        onEdit={onEdit}
        onDelete={onDelete}
        onStopRecurring={onStopRecurring}
      />
    </View>
  );
}

/** Multi-select, which is exactly what `Chip` was split out of `CategoryChips` for. */
function categoriesRow(feed: TransactionFeed, styles: ReturnType<typeof useStyles>) {
  if (feed.categories.length < 2) return null;
  return (
    <ScrollView
      horizontal
      showsHorizontalScrollIndicator={false}
      keyboardShouldPersistTaps="handled"
      style={styles.chipRail}
      contentContainerStyle={styles.chips}
    >
      {feed.categories.map((cat) => (
        <Chip
          key={cat.id}
          label={cat.name}
          on={feed.filter.categoryIds.includes(cat.id)}
          onPress={() => feed.toggleCategory(cat.id)}
        />
      ))}
    </ScrollView>
  );
}

const useStyles = makeStyles(({ w }) => ({
  screen: { flex: 1 },
  head: { gap: 12 },
  header: {
    flexDirection: 'row',
    alignItems: 'flex-end',
    justifyContent: 'space-between',
    paddingTop: 4,
    paddingBottom: 10,
  },
  hero: {
    padding: 22,
    flexDirection: 'row',
    alignItems: 'flex-end',
    justifyContent: 'space-between',
  },
  heroMeta: { gap: 6, alignItems: 'flex-end', paddingBottom: 4 },
  search: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 9,
    height: 38,
    paddingHorizontal: 14,
    borderRadius: radius.pill,
    backgroundColor: w(0.04),
    borderWidth: 1,
    borderColor: w(0.06),
  },
  searchInput: { flex: 1, height: 38 },
  /* Bled out to the screen edges so the chips that don't fit peek in, rather
     than stopping flush at the gutter and reading as the whole set. */
  chipRail: { marginHorizontal: -(GUTTER + 4) },
  chips: { gap: 8, paddingHorizontal: GUTTER + 4, paddingVertical: 2 },
  dayHead: { paddingTop: 16, paddingBottom: 10 },
  yearHead: { paddingTop: 26 },
  dayUnderYear: { paddingTop: 8 },
  empty: { padding: 22, gap: 10, marginTop: 18, alignItems: 'flex-start' },
  footer: { paddingTop: 18, textAlign: 'center' },
}));
