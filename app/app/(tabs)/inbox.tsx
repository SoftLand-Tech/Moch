import React, { useCallback, useState } from 'react'
import { View, StyleSheet, RefreshControl } from 'react-native'
import { SafeAreaView } from 'react-native-safe-area-context'
import { useStore } from '@nanostores/react'
import { router } from 'expo-router'
import { ScreenShell } from '../../src/components/ScreenShell'
import {
  Hero,
  IconTile,
  ListGroup,
  Row,
  ScreenScroll,
  SectionLabel,
  Txt,
  type IconName,
} from '../../src/components/ui'
import { C, useStyles } from '../../src/lib/theme'
import { useT } from '../../src/lib/strings'
import { switchToSession } from '../../src/lib/chat'
import { loadSessions } from '../../src/lib/sessionList'
import {
  inboxItems,
  groupInbox,
  inboxAgeLabel,
  type InboxItem,
  type InboxKind,
} from '../../src/lib/inbox'

/**
 * The Inbox: every chat that wants something from the user, in one list —
 * questions blocking a turn (`Needs you`), turns that finished while the app
 * was away (`Finished`), and turns that failed (`Failed`).
 *
 * Read-only over state that already exists (lib/inbox joins the pending map,
 * the attention marks and the session rows). No RPC of its own: a tap is a
 * plain `switchToSession` + navigation, which is exactly what a chat-list row
 * does, and its failure banner (chatBanner) is already owned by the chat
 * screen — so the catch here stays silent on purpose, same as the Chats list.
 */

/** Kind → the section label's accent icon and the row's leading tile. */
const SECTION_ICON: Record<InboxKind, IconName> = {
  ask: 'triangle-alert',
  done: 'circle-check',
  error: 'circle-x',
}

const SECTION_KEY: Record<InboxKind, string> = {
  ask: 'inbox.section.ask',
  done: 'inbox.section.done',
  error: 'inbox.section.error',
}

export default function Inbox() {
  const s = useStyles(makeS)
  return (
    <SafeAreaView style={s.frame} edges={['bottom']}>
      <InboxInner />
    </SafeAreaView>
  )
}

function InboxInner() {
  const s = useStyles(makeS)
  // useT subscribes to the locale atom: an open screen re-translates on a
  // language switch, including the mapped section labels.
  const t = useT()
  const items = useStore(inboxItems)
  const [refreshing, setRefreshing] = useState(false)

  // Sections keep the contract's order (Needs you → Finished → Failed) and
  // drop empties, so a quiet day is one short list instead of three headers.
  const groups = groupInbox(items)
  const order: InboxKind[] = ['ask', 'done', 'error']
  const sections = order
    .filter((k) => groups[k].length > 0)
    .map((k) => ({ kind: k, title: t(SECTION_KEY[k]), data: groups[k] }))

  const open = useCallback((item: InboxItem) => {
    // Navigate first: switchToSession swaps the chat content synchronously
    // (entry reuse or placeholder) and backgrounds the resume. On failure the
    // user is already on the chat tab, where chatBanner offers the retry —
    // the same contract the Chats list and the drawer use.
    router.navigate('/(tabs)/chat')
    void switchToSession(item.storedId).catch(() => {
      // The chat screen's retry banner owns the failure.
    })
  }, [])

  const refresh = useCallback(async () => {
    setRefreshing(true)
    try {
      await loadSessions({ force: true })
    } finally {
      setRefreshing(false)
    }
  }, [])

  const refreshControl = (
    <RefreshControl refreshing={refreshing} onRefresh={refresh} tintColor={C.textDim} />
  )

  return (
    <ScreenShell title={t('inbox.title')} mode="bar">
      {sections.length === 0 ? (
        <ScreenScroll
          refreshControl={refreshControl}
          contentContainerStyle={s.emptyContent}
        >
          <Hero title={t('inbox.empty.headline')}>
            <Txt size={12.5} color={C.textFaint} center style={s.emptyCaption}>
              {t('inbox.empty.caption')}
            </Txt>
          </Hero>
        </ScreenScroll>
      ) : (
        <ScreenScroll refreshControl={refreshControl}>
          {sections.map((section) => (
            <View key={section.kind}>
              <SectionLabel icon={SECTION_ICON[section.kind]} count={section.data.length}>
                {section.title}
              </SectionLabel>
              <ListGroup>
                {section.data.map((item) => {
                  const age = inboxAgeLabel(item.at, Date.now(), t)
                  const title = item.title || t('inbox.untitled')
                  return (
                    <Row
                      key={`${item.kind}:${item.storedId}`}
                      lead={<IconTile name={SECTION_ICON[item.kind]} />}
                      title={title}
                      subtitle={item.detail}
                      end={
                        age ? (
                          <Txt size={11} mono color={C.textFaint}>
                            {age}
                          </Txt>
                        ) : undefined
                      }
                      chevron
                      onPress={() => open(item)}
                      accessibilityLabel={title}
                      testID={`${item.kind}:${item.storedId}`}
                    />
                  )
                })}
              </ListGroup>
            </View>
          ))}
        </ScreenScroll>
      )}
    </ScreenShell>
  )
}

const makeS = () => StyleSheet.create({
  frame: { flex: 1, backgroundColor: C.bg },
  emptyContent: { flexGrow: 1, justifyContent: 'center' },
  emptyCaption: { marginTop: 8, maxWidth: 260 },
})
