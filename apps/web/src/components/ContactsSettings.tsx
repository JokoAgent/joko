import { useEffect, useMemo, useRef, useState, type ChangeEvent, type FormEvent, type JSX } from "react";
import {
  Building2,
  Check,
  Download,
  FileUp,
  GitMerge,
  Link2,
  MonitorSmartphone,
  Pencil,
  Plus,
  RefreshCw,
  Search,
  ShieldCheck,
  Sparkles,
  Trash2,
  UserRound,
  UsersRound
} from "lucide-react";
import type { AppController } from "../controller.js";
import { authenticatedConnectionKey } from "../connection-owner.js";
import { CONTACTS_TOOL_POLICY_ID, contactsDraftOwnerMatches } from "../contacts-draft.js";
import type {
  ContactDirectoryView,
  ContactDraftView,
  ContactDuplicateCandidateView,
  ContactDuplicatePairView,
  ContactEventInputView,
  ContactGroupView,
  ContactIdentityInputView,
  ContactKindView,
  Locale,
  ContactListPageView,
  ContactPatchView,
  ContactProfileView,
  ContactRelationView,
  ContactStatusView,
  ContactSyncCandidateView,
  ContactSyncPeerView,
  ContactSyncStatusView,
  ContactSummaryView,
  ContactVCardImportDecisionKindView,
  ContactVCardImportDecisionView,
  ContactVCardImportPreviewEntryView,
  ContactVCardImportPreviewView,
  ContactVCardImportResultView
} from "../model.js";
import type { Translator } from "./types.js";
import { Button, ErrorBanner, IconButton, Modal, SelectControl, Spinner, SwitchControl, cx } from "./ui.js";
import "./contacts-settings.css";

interface ContactEditorState {
  readonly mode: "create" | "edit";
  readonly contact?: ContactProfileView;
}

interface RelationEditorState {
  readonly contact: ContactProfileView;
  readonly relation?: ContactRelationView;
}

interface PendingCreateReview {
  readonly draft: ContactDraftView;
  readonly candidates: readonly ContactDuplicateCandidateView[];
}

interface MergeConfirmation {
  readonly target: ContactSummaryView;
  readonly merged: ContactSummaryView;
}

type ContactImportSource = "vcard" | "system";

interface ContactsSettingsProps {
  readonly controller: AppController;
  readonly locale: Locale;
  readonly t: Translator;
}

export function ContactsSettings(props: ContactsSettingsProps): JSX.Element {
  const state = props.controller.state;
  const ownerKey = authenticatedConnectionKey(state) ?? JSON.stringify([state.activeProfile?.id, state.connectionState]);
  return <ContactsSettingsContent key={ownerKey} {...props} />;
}

function ContactsSettingsContent({ controller, locale, t }: ContactsSettingsProps): JSX.Element {
  const currentController = useRef(controller);
  currentController.current = controller;
  const translateRef = useRef(t);
  translateRef.current = t;
  const contactsPolicy = controller.state.snapshot?.settings.toolPolicies.find(policy => policy.toolProviderId === CONTACTS_TOOL_POLICY_ID);
  const [directory, setDirectory] = useState<ContactDirectoryView>();
  const [syncStatus, setSyncStatus] = useState<ContactSyncStatusView>();
  const [syncError, setSyncError] = useState<string>();
  const [candidateToGrant, setCandidateToGrant] = useState<ContactSyncCandidateView>();
  const [peerToRevoke, setPeerToRevoke] = useState<ContactSyncPeerView>();
  const [groups, setGroups] = useState<readonly ContactGroupView[]>([]);
  const [page, setPage] = useState<ContactListPageView>({ contacts: [], total: 0 });
  const [profile, setProfile] = useState<ContactProfileView>();
  const [selectedId, setSelectedId] = useState<string>();
  const [query, setQuery] = useState("");
  const [appliedQuery, setAppliedQuery] = useState("");
  const [kind, setKind] = useState<ContactKindView | "all">("all");
  const [status, setStatus] = useState<ContactStatusView | "all">("all");
  const [groupId, setGroupId] = useState("");
  const [loading, setLoading] = useState(true);
  const [detailLoading, setDetailLoading] = useState(false);
  const [busy, setBusy] = useState<string>();
  const [error, setError] = useState<string>();
  const [reloadToken, setReloadToken] = useState(0);
  const [catalogGeneration, setCatalogGeneration] = useState(0);
  const [editor, setEditor] = useState<ContactEditorState>();
  const [identityOpen, setIdentityOpen] = useState(false);
  const [eventOpen, setEventOpen] = useState(false);
  const [relationEditor, setRelationEditor] = useState<RelationEditorState>();
  const [groupManagerOpen, setGroupManagerOpen] = useState(false);
  const [deleteContact, setDeleteContact] = useState<ContactProfileView>();
  const [pendingCreate, setPendingCreate] = useState<PendingCreateReview>();
  const [duplicatePairs, setDuplicatePairs] = useState<readonly ContactDuplicatePairView[]>();
  const [manualMergeTarget, setManualMergeTarget] = useState<ContactSummaryView>();
  const [mergeConfirmation, setMergeConfirmation] = useState<MergeConfirmation>();
  const [mergeError, setMergeError] = useState<string>();
  const mergeInFlight = useRef(false);
  const mergeButtonRef = useRef<HTMLButtonElement>(null);
  const [importPreview, setImportPreview] = useState<{ readonly source: ContactImportSource; readonly preview: ContactVCardImportPreviewView }>();
  const [importResult, setImportResult] = useState<{ readonly source: ContactImportSource; readonly result: ContactVCardImportResultView }>();
  const [systemImportAvailable, setSystemImportAvailable] = useState(false);
  const systemImportRequest = useRef<AbortController | undefined>(undefined);
  const fileInputRef = useRef<HTMLInputElement>(null);

  useEffect(() => () => systemImportRequest.current?.abort(), []);

  const listOptions = useMemo(() => ({
    ...(appliedQuery.trim() === "" ? {} : { query: appliedQuery.trim() }),
    ...(kind === "all" ? {} : { kind }),
    ...(status === "all" ? {} : { status }),
    ...(groupId === "" ? {} : { groupId }),
    pageSize: 100,
    pageOffset: 0
  }), [appliedQuery, groupId, kind, status]);
  const loadedCatalog = useRef<{
    readonly options: typeof listOptions;
    readonly revision: bigint;
    readonly count: number;
  } | undefined>(undefined);
  const catalogRefreshing = useRef(false);

  useEffect(() => {
    const abort = new AbortController();
    catalogRefreshing.current = true;
    setLoading(true);
    setError(undefined);
    void currentController.current.getContactDirectory(abort.signal).then(async (nextDirectory) => {
      if (abort.signal.aborted) return;
      const [nextGroups, firstPage] = await Promise.all([
        currentController.current.listContactGroups(abort.signal),
        currentController.current.listContacts(listOptions, abort.signal)
      ]);
      let nextPage = firstPage;
      const contacts = [...nextPage.contacts];
      while (!abort.signal.aborted && nextPage.nextPageOffset !== undefined) {
        const current = loadedCatalog.current;
        if (current === undefined || current.options !== listOptions || contacts.length >= current.count) break;
        const offset = nextPage.nextPageOffset;
        nextPage = await currentController.current.listContacts({ ...listOptions, pageOffset: offset }, abort.signal);
        contacts.push(...nextPage.contacts);
        if (nextPage.nextPageOffset !== undefined && nextPage.nextPageOffset <= offset) break;
      }
      if (abort.signal.aborted) return;
      loadedCatalog.current = { options: listOptions, revision: nextDirectory.revision, count: contacts.length };
      setDirectory(nextDirectory);
      setSystemImportAvailable(nextDirectory.systemImportAvailable === true);
      setGroups(nextGroups);
      setPage({ ...nextPage, contacts });
      setSelectedId((current) => current !== undefined && contacts.some((contact) => contact.id === current)
        ? current : contacts[0]?.id);
      setCatalogGeneration(value => value + 1);
    }).catch((reason: unknown) => {
      if (!abort.signal.aborted) setError(errorMessage(reason, translateRef.current("contacts.loadFailed")));
    }).finally(() => {
      if (!abort.signal.aborted) {
        catalogRefreshing.current = false;
        setLoading(false);
      }
    });
    return () => {
      catalogRefreshing.current = false;
      abort.abort();
    };
  }, [listOptions, reloadToken]);

  useEffect(() => {
    const abort = new AbortController();
    let loadingSync = false;
    let checkingDirectory = false;
    const load = async (): Promise<void> => {
      if (loadingSync || abort.signal.aborted) return;
      loadingSync = true;
      try {
        const value = await currentController.current.getContactSyncStatus(abort.signal);
        if (!abort.signal.aborted) {
          setSyncStatus(value);
          setSyncError(undefined);
        }
      } catch (reason) {
        if (!abort.signal.aborted) setSyncError(errorMessage(reason, translateRef.current("contacts.syncLoadFailed")));
      } finally {
        loadingSync = false;
      }
    };
    const checkDirectory = async (): Promise<void> => {
      const current = loadedCatalog.current;
      if (checkingDirectory || catalogRefreshing.current || abort.signal.aborted || current === undefined) return;
      checkingDirectory = true;
      try {
        const next = await currentController.current.getContactDirectory(abort.signal);
        if (!abort.signal.aborted && !catalogRefreshing.current && loadedCatalog.current?.revision === current.revision) {
          setSystemImportAvailable(next.systemImportAvailable === true);
          if (next.revision !== current.revision) setReloadToken(value => value + 1);
        }
      } catch {
        // A transient background read leaves the current directory visible until the next check.
      } finally {
        checkingDirectory = false;
      }
    };
    setSyncStatus(undefined);
    setSyncError(undefined);
    void load();
    const timer = setInterval(() => { void load(); void checkDirectory(); }, 5_000);
    return () => {
      clearInterval(timer);
      abort.abort();
    };
  }, []);

  useEffect(() => {
    if (selectedId === undefined) {
      setProfile(undefined);
      setDetailLoading(false);
      return;
    }
    const abort = new AbortController();
    setProfile(current => current?.id === selectedId ? current : undefined);
    setDetailLoading(true);
    void currentController.current.getContact(selectedId, abort.signal).then((contact) => {
      if (!abort.signal.aborted) setProfile(contact);
    }).catch((reason: unknown) => {
      if (!abort.signal.aborted) {
        setProfile(undefined);
        setError(errorMessage(reason, translateRef.current("contacts.loadContactFailed")));
      }
    }).finally(() => {
      if (!abort.signal.aborted) setDetailLoading(false);
    });
    return () => abort.abort();
  }, [catalogGeneration, selectedId]);

  const run = async <T,>(key: string, action: () => Promise<T>): Promise<T | undefined> => {
    setBusy(key);
    setError(undefined);
    try {
      return await action();
    } catch (reason) {
      setError(errorMessage(reason, t("contacts.actionFailed")));
      return undefined;
    } finally {
      setBusy(undefined);
    }
  };

  const organizeContacts = (trigger: HTMLButtonElement): void => {
    const { activeProfile, connectionGeneration, navigationRevision } = controller.state;
    if (directory?.enabled !== true || contactsPolicy === undefined || activeProfile === undefined || busy !== undefined) return;
    const owner = { profileId: activeProfile.id, serverId: activeProfile.serverId };
    const enableTools = !contactsPolicy.userEffectiveEnabled;
    const isCurrent = (): boolean => {
      const state = currentController.current.state;
      return trigger.isConnected && trigger.ownerDocument.defaultView !== null && contactsDraftOwnerMatches(owner, state.activeProfile)
        && state.connectionState === "connected" && state.connectionGeneration === connectionGeneration
        && state.route.kind === "settings" && state.navigationRevision === navigationRevision;
    };
    if (!isCurrent()) return;
    void run("organize", async () => {
      const current = await controller.getContactDirectory();
      if (!isCurrent()) return;
      if (!current.enabled) {
        setDirectory(current);
        throw new Error(t("contacts.organizeDirectoryDisabled"));
      }
      const policy = currentController.current.state.snapshot.settings.toolPolicies.find(item => item.toolProviderId === CONTACTS_TOOL_POLICY_ID);
      if (policy === undefined || (!policy.userEffectiveEnabled && !enableTools)) throw new Error(t("contacts.organizeToolsDisabled"));
      if (!policy.userEffectiveEnabled) await controller.updateToolPolicySettings(CONTACTS_TOOL_POLICY_ID, undefined, { enabled: true });
      if (isCurrent()) controller.navigate({ kind: "newSession", contactsDraft: owner }, { isCurrent });
    });
  };

  const refresh = (preferredId?: string): void => {
    if (preferredId !== undefined) setSelectedId(preferredId);
    setReloadToken((value) => value + 1);
  };

  const applyContactMutation = (contact: ContactProfileView, nextDirectory: ContactDirectoryView): void => {
    setDirectory(nextDirectory);
    setProfile(contact);
    setSelectedId(contact.id);
    refresh(contact.id);
  };

  const submitContact = async (draft: ContactDraftView | ContactPatchView): Promise<void> => {
    if (editor === undefined || directory === undefined) return;
    if (editor.mode === "create") {
      const created = await run("contact-save", () => controller.createContact(directory.revision, draft as ContactDraftView));
      if (created === undefined) return;
      setDirectory(created.directory);
      if (created.contact === undefined) {
        setPendingCreate({ draft: draft as ContactDraftView, candidates: created.candidates });
      } else {
        setEditor(undefined);
        applyContactMutation(created.contact, created.directory);
      }
      return;
    }
    const contact = editor.contact;
    if (contact === undefined) return;
    const updated = await run("contact-save", () => controller.updateContact(contact.id, contact.revision, draft as ContactPatchView));
    if (updated !== undefined) {
      setEditor(undefined);
      applyContactMutation(updated.contact, updated.directory);
    }
  };

  const createDespiteCandidates = async (): Promise<void> => {
    if (pendingCreate === undefined || directory === undefined) return;
    const result = await run("contact-save", () => controller.createContact(
      directory.revision,
      pendingCreate.draft,
      pendingCreate.candidates.filter((candidate) => candidate.matchType === "name").map((candidate) => candidate.contactId)
    ));
    if (result?.contact === undefined) return;
    setPendingCreate(undefined);
    setEditor(undefined);
    applyContactMutation(result.contact, result.directory);
  };

  const confirmSelected = async (): Promise<void> => {
    if (profile === undefined) return;
    const result = await run("contact-confirm", () => controller.confirmContact(profile.id, profile.revision));
    if (result !== undefined) applyContactMutation(result.contact, result.directory);
  };

  const deleteSelected = async (): Promise<void> => {
    if (deleteContact === undefined) return;
    const result = await run("contact-delete", () => controller.deleteContact(deleteContact.id, deleteContact.revision));
    if (result === undefined) return;
    setDirectory(result);
    setDeleteContact(undefined);
    setProfile(undefined);
    setSelectedId(undefined);
    refresh();
  };

  const addIdentity = async (identity: ContactIdentityInputView): Promise<void> => {
    if (profile === undefined) return;
    const result = await run("identity-add", () => controller.addContactIdentity(profile.id, profile.revision, identity));
    if (result !== undefined) {
      setIdentityOpen(false);
      applyContactMutation(result.contact, result.directory);
    }
  };

  const removeIdentity = async (identityId: string): Promise<void> => {
    if (profile === undefined) return;
    const result = await run(`identity-remove:${identityId}`, () => controller.removeContactIdentity(profile.id, profile.revision, identityId));
    if (result !== undefined) applyContactMutation(result.contact, result.directory);
  };

  const addEvent = async (event: ContactEventInputView): Promise<void> => {
    if (profile === undefined) return;
    const result = await run("event-add", () => controller.appendContactEvent(profile.id, profile.revision, event));
    if (result !== undefined) {
      setEventOpen(false);
      applyContactMutation(result.contact, result.directory);
    }
  };

  const removeEvent = async (eventId: string): Promise<void> => {
    if (profile === undefined) return;
    const result = await run(`event-remove:${eventId}`, () => controller.removeContactEvent(profile.id, profile.revision, eventId));
    if (result !== undefined) applyContactMutation(result.contact, result.directory);
  };

  const toggleGroup = async (group: ContactGroupView, member: boolean): Promise<void> => {
    if (profile === undefined) return;
    const result = await run(`group-member:${group.id}`, () => controller.setContactGroupMembership(profile.id, profile.revision, group.id, member));
    if (result !== undefined) applyContactMutation(result.contact, result.directory);
  };

  const saveRelation = async (toContactId: string, relation: string, note: string): Promise<void> => {
    if (relationEditor === undefined) return;
    const owner = relationEditor.contact;
    const existing = relationEditor.relation;
    const result = existing === undefined
      ? await run("relation-save", () => controller.addContactRelation(owner.id, owner.revision, toContactId, relation, note))
      : await run("relation-save", () => controller.updateContactRelation(owner.id, owner.revision, existing.id, existing.revision, relation, note));
    if (result !== undefined) {
      setRelationEditor(undefined);
      applyContactMutation(result.contact, result.directory);
    }
  };

  const removeRelation = async (relation: ContactRelationView): Promise<void> => {
    if (profile === undefined) return;
    const result = await run(`relation-remove:${relation.id}`, () => controller.removeContactRelation(profile.id, profile.revision, relation.id));
    if (result !== undefined) applyContactMutation(result.contact, result.directory);
  };

  const loadDuplicates = async (): Promise<void> => {
    const result = await run("duplicate-scan", () => controller.scanContactDuplicates(100));
    if (result !== undefined) {
      setDirectory(result.directory);
      setDuplicatePairs(result.pairs);
    }
  };

  const confirmMerge = (target: ContactSummaryView, merged: ContactSummaryView): void => {
    if (target.id === merged.id || mergeInFlight.current) return;
    setMergeError(undefined);
    setMergeConfirmation({ target, merged });
  };

  const closeMergeConfirmation = (): void => {
    if (mergeInFlight.current) return;
    setMergeConfirmation(undefined);
    if (mergeError !== undefined) {
      setMergeError(undefined);
      setManualMergeTarget(undefined);
      setDuplicatePairs(undefined);
      setLoading(true);
      refresh();
    }
  };

  const mergeContacts = async (): Promise<void> => {
    if (mergeConfirmation === undefined || mergeInFlight.current || busy !== undefined || mergeError !== undefined) return;
    const { target, merged } = mergeConfirmation;
    mergeInFlight.current = true;
    setBusy("contact-merge");
    setError(undefined);
    try {
      const result = await controller.mergeContacts(target.id, target.revision, merged.id, merged.revision);
      setMergeConfirmation(undefined);
      setManualMergeTarget(undefined);
      setDuplicatePairs((pairs) => pairs?.filter((pair) => pair.first.id !== result.mergedContactId && pair.second.id !== result.mergedContactId));
      applyContactMutation(result.target, result.directory);
    } catch (reason) {
      setMergeError(errorMessage(reason, t("contacts.actionFailed")));
    } finally {
      mergeInFlight.current = false;
      setBusy(undefined);
    }
  };

  const selectVCard = async (event: ChangeEvent<HTMLInputElement>): Promise<void> => {
    const file = event.target.files?.[0];
    event.target.value = "";
    if (file === undefined) return;
    const preview = await run("vcard-preview", async () => controller.previewContactVCardImport(await file.text()));
    if (preview !== undefined) setImportPreview({ source: "vcard", preview });
  };

  const previewSystemImport = async (): Promise<void> => {
    if (systemImportRequest.current !== undefined) return;
    const request = new AbortController();
    systemImportRequest.current = request;
    setBusy("system-preview");
    setError(undefined);
    try {
      const preview = await controller.previewSystemContactImport(request.signal);
      if (!request.signal.aborted) setImportPreview({ source: "system", preview });
    } catch (reason) {
      if (!request.signal.aborted) setError(errorMessage(reason, t("contacts.actionFailed")));
    } finally {
      systemImportRequest.current = undefined;
      setBusy(undefined);
    }
  };

  const commitImport = async (selections: readonly ContactImportSelection[]): Promise<void> => {
    if (importPreview === undefined) return;
    const { source, preview } = importPreview;
    const request = source === "system" ? new AbortController() : undefined;
    systemImportRequest.current = request;
    const result = await run("import-commit", async () => {
      const decisions = await contactImportDecisions(controller, preview, selections, request?.signal);
      request?.signal.throwIfAborted();
      return source === "system"
        ? controller.commitSystemContactImport(preview.previewId, preview.directoryRevision, decisions, request?.signal)
        : controller.commitContactVCardImport(preview.previewId, preview.directoryRevision, decisions);
    });
    systemImportRequest.current = undefined;
    if (result === undefined || request?.signal.aborted) return;
    setDirectory(result.directory);
    setImportPreview(undefined);
    setImportResult({ source, result });
    refresh(result.contactIds[0]);
  };

  const exportContacts = async (ids: readonly string[]): Promise<void> => {
    const exported = await run("vcard-export", () => controller.exportContactsVCard(ids));
    if (exported === undefined) return;
    downloadText(exported.text, exported.suggestedFileName, "text/vcard;charset=utf-8", fileInputRef.current?.ownerDocument ?? document);
  };

  const toggleContactSync = async (): Promise<void> => {
    if (syncStatus === undefined) return;
    const next = await run("sync-toggle", () => controller.setContactSyncEnabled(
      syncStatus.configurationRevision,
      !syncStatus.enabled
    ));
    if (next !== undefined) setSyncStatus(next);
  };

  const grantContactSyncCandidate = async (): Promise<void> => {
    if (candidateToGrant === undefined) return;
    const next = await run("sync-grant", () => controller.grantContactSyncPeer(
      candidateToGrant.nodeId,
      candidateToGrant.fingerprint
    ));
    if (next !== undefined) {
      setSyncStatus(next);
      setCandidateToGrant(undefined);
    }
  };

  const revokeContactSyncPeer = async (): Promise<void> => {
    if (peerToRevoke === undefined) return;
    const next = await run("sync-revoke", () => controller.revokeContactSyncPeer(
      peerToRevoke.peerId,
      peerToRevoke.revision
    ));
    if (next !== undefined) {
      setSyncStatus(next);
      setPeerToRevoke(undefined);
    }
  };

  const syncContactsNow = async (): Promise<void> => {
    const next = await run("sync-now", () => controller.syncContactsNow());
    if (next !== undefined) {
      setSyncStatus(next);
      refresh();
    }
  };

  const loadMore = async (): Promise<void> => {
    const loaded = loadedCatalog.current;
    const offset = page.nextPageOffset;
    if (loading || loaded === undefined || loaded.options !== listOptions || offset === undefined) return;
    const next = await run("contact-more", () => controller.listContacts({ ...listOptions, pageOffset: offset }));
    if (next === undefined || loadedCatalog.current !== loaded) return;
    const contacts = [...page.contacts, ...next.contacts];
    loadedCatalog.current = { ...loaded, count: contacts.length };
    setPage({ ...next, contacts });
  };

  return <section className="contacts-settings">
    <header className="contacts-settings__heading">
      <div>
        <h2>{t("contacts.title")}</h2>
        <p>{t("contacts.body")}</p>
      </div>
      <div className="contacts-settings__header-actions">
        <input ref={fileInputRef} className="contacts-settings__file" type="file" accept=".vcf,.vcard,text/vcard,text/x-vcard" onChange={selectVCard} />
        <Button onClick={() => fileInputRef.current?.click()} disabled={busy !== undefined}><FileUp aria-hidden="true" />{t("contacts.import")}</Button>
        {systemImportAvailable && directory?.enabled === true && <Button onClick={() => void previewSystemImport()} disabled={busy !== undefined}>
          <UsersRound aria-hidden="true" />{t("contacts.systemImport")}
        </Button>}
        <Button onClick={() => void exportContacts([])} disabled={busy !== undefined}><Download aria-hidden="true" />{t("contacts.exportAll")}</Button>
        {directory?.enabled === true && contactsPolicy !== undefined && <Button
          onClick={(event) => organizeContacts(event.currentTarget)} disabled={busy !== undefined || controller.state.connectionState !== "connected"}>
          {busy === "organize" ? <Spinner /> : <Sparkles aria-hidden="true" />}
          {t(contactsPolicy.userEffectiveEnabled ? "contacts.organize" : "contacts.organizeEnableTools")}
        </Button>}
        <Button tone="primary" onClick={() => setEditor({ mode: "create" })} disabled={directory === undefined || busy !== undefined}><Plus aria-hidden="true" />{t("contacts.new")}</Button>
      </div>
    </header>
    {error !== undefined && <ErrorBanner message={error} onRetry={() => refresh()} onClose={() => setError(undefined)} />}
    <div className="contacts-directory-card settings-card">
      <div>
        <strong>{t("contacts.directory")}</strong>
        <span>{directory?.enabled === true ? t("contacts.directoryEnabled") : t("contacts.directoryDisabled")}</span>
      </div>
      <div className="contacts-directory-card__stats" aria-label={t("contacts.statistics")}>
        <ContactStat value={directory?.people ?? 0} label={t("contacts.people")} />
        <ContactStat value={directory?.organizations ?? 0} label={t("contacts.organizations")} />
        <ContactStat value={directory?.pending ?? 0} label={t("contacts.pending")} />
        <ContactStat value={directory?.groups ?? 0} label={t("contacts.groups")} />
      </div>
      <SwitchControl
        aria-label={t("contacts.enableDirectory")}
        checked={directory?.enabled === true}
        disabled={directory === undefined || busy !== undefined}
        onChange={() => {
          if (directory === undefined) return;
          void run("directory-enabled", () => controller.setContactDirectoryEnabled(directory.revision, !directory.enabled)).then((next) => {
            if (next !== undefined) setDirectory(next);
          });
        }}
      />
    </div>
    <ContactSyncPanel
      status={syncStatus}
      error={syncError}
      busy={busy}
      locale={locale}
      t={t}
      onToggle={() => void toggleContactSync()}
      onSync={() => void syncContactsNow()}
      onGrant={setCandidateToGrant}
      onRevoke={setPeerToRevoke}
    />
    <div className="contacts-workbench">
      <aside className="contacts-catalog" aria-label={t("contacts.directory")}>
        <form className="contacts-search" onSubmit={(event) => { event.preventDefault(); setAppliedQuery(query); }}>
          <Search aria-hidden="true" />
          <input value={query} onChange={(event) => setQuery(event.currentTarget.value)} placeholder={t("contacts.searchPlaceholder")} aria-label={t("common.search")} />
          <Button tone="ghost" type="submit">{t("common.search")}</Button>
        </form>
        <div className="contacts-filters">
          <SelectControl value={kind} aria-label={t("contacts.filterKind")} onChange={(event) => setKind(event.target.value as ContactKindView | "all")}>
            <option value="all">{t("contacts.allKinds")}</option>
            <option value="person">{t("contacts.person")}</option>
            <option value="organization">{t("contacts.organization")}</option>
          </SelectControl>
          <SelectControl value={status} aria-label={t("contacts.filterStatus")} onChange={(event) => setStatus(event.target.value as ContactStatusView | "all")}>
            <option value="all">{t("contacts.allStatuses")}</option>
            <option value="confirmed">{t("contacts.confirmed")}</option>
            <option value="pending">{t("contacts.pending")}</option>
          </SelectControl>
          <SelectControl value={groupId} aria-label={t("contacts.filterGroup")} onChange={(event) => setGroupId(event.target.value)}>
            <option value="">{t("contacts.allGroups")}</option>
            {groups.map((group) => <option key={group.id} value={group.id}>{group.name}</option>)}
          </SelectControl>
        </div>
        <div className="contacts-catalog__meta">
          <span>{t("contacts.results", { count: page.total })}</span>
          <Button tone="ghost" onClick={() => setGroupManagerOpen(true)}><UsersRound aria-hidden="true" />{t("contacts.manageGroups")}</Button>
          <Button tone="ghost" onClick={() => void loadDuplicates()} disabled={busy !== undefined}>{t("contacts.findDuplicates")}</Button>
        </div>
        <div className="contacts-list" aria-busy={loading}>
          {loading && page.contacts.length === 0 && <div className="contacts-empty"><Spinner />{t("common.loading")}</div>}
          {!loading && page.contacts.length === 0 && <div className="contacts-empty">{t("contacts.empty")}</div>}
          {page.contacts.map((contact) => <button
            type="button"
            key={contact.id}
            className={cx("contacts-list__item", selectedId === contact.id && "is-active")}
            aria-pressed={selectedId === contact.id}
            onClick={() => setSelectedId(contact.id)}
          >
            <ContactAvatar contact={contact} />
            <span><strong>{contact.displayName}</strong><small>{contact.summary || contact.aliases.join(" · ") || contactKindLabel(contact.kind, t)}</small></span>
            {contact.status === "pending" && <em>{t("contacts.pending")}</em>}
          </button>)}
          {page.nextPageOffset !== undefined && <Button className="contacts-list__more" onClick={() => void loadMore()} disabled={loading || busy !== undefined}>{t("common.loadMore")}</Button>}
        </div>
      </aside>
      <article className="contact-detail" aria-busy={detailLoading}>
        {detailLoading && profile === undefined && <div className="contacts-empty"><Spinner />{t("common.loading")}</div>}
        {!detailLoading && profile === undefined && <div className="contacts-empty contacts-empty--detail"><UserRound aria-hidden="true" /><strong>{t("contacts.selectPrompt")}</strong><span>{t("contacts.selectPromptBody")}</span></div>}
        {profile !== undefined && <>
          <header className="contact-detail__header">
            <ContactAvatar contact={profile} large />
            <div><h3>{profile.displayName}</h3><p>{profile.summary || contactKindLabel(profile.kind, t)}</p></div>
            <div className="contact-detail__actions">
              {profile.status === "pending" && <Button tone="primary" onClick={() => void confirmSelected()} disabled={busy !== undefined}><Check aria-hidden="true" />{t("contacts.confirmContact")}</Button>}
              <IconButton label={t("contacts.exportSelected")} onClick={() => void exportContacts([profile.id])} disabled={busy !== undefined}><Download aria-hidden="true" /></IconButton>
              <IconButton label={t("contacts.mergeInto")} buttonRef={mergeButtonRef} onClick={() => setManualMergeTarget(profile)}
                disabled={busy !== undefined || loading || detailLoading || profile.id !== selectedId}><GitMerge aria-hidden="true" /></IconButton>
              <IconButton label={t("common.edit")} onClick={() => setEditor({ mode: "edit", contact: profile })}><Pencil aria-hidden="true" /></IconButton>
              <IconButton label={t("common.delete")} onClick={() => setDeleteContact(profile)}><Trash2 aria-hidden="true" /></IconButton>
            </div>
          </header>
          <div className="contact-detail__meta">
            <span>{contactKindLabel(profile.kind, t)}</span><span>{contactStatusLabel(profile.status, t)}</span><span>{contactSourceLabel(profile.source, t)}</span>
            <span>{t("contacts.updated", { date: formatContactDate(profile.updatedAt, locale) })}</span>
          </div>
          {profile.aliases.length > 0 && <DetailSection title={t("contacts.aliases")}><div className="contact-tags">{profile.aliases.map((alias) => <span key={alias}>{alias}</span>)}</div></DetailSection>}
          {profile.narrative !== "" && <DetailSection title={t("contacts.narrative")}><p className="contact-prose">{profile.narrative}</p></DetailSection>}
          {profile.agentNotes !== "" && <DetailSection title={t("contacts.agentNotes")} privateLabel={t("contacts.private")}><p className="contact-prose">{profile.agentNotes}</p></DetailSection>}
          <DetailSection title={t("contacts.identities")} action={<Button tone="ghost" onClick={() => setIdentityOpen(true)}><Plus aria-hidden="true" />{t("common.add")}</Button>}>
            {profile.identities.length === 0 ? <p className="contact-muted">{t("contacts.noIdentities")}</p> : <div className="contact-record-list">{profile.identities.map((identity) => <div key={identity.id}>
              <span><strong>{identity.platform}</strong><small>{identity.value}{identity.label === "" ? "" : ` · ${identity.label}`}{identity.note === "" ? "" : ` · ${identity.note}`}</small></span>
              <IconButton label={t("common.remove")} onClick={() => void removeIdentity(identity.id)} disabled={busy !== undefined}><Trash2 aria-hidden="true" /></IconButton>
            </div>)}</div>}
          </DetailSection>
          <DetailSection title={t("contacts.groups")} action={<Button tone="ghost" onClick={() => setGroupManagerOpen(true)}>{t("contacts.manageGroups")}</Button>}>
            {groups.length === 0 ? <p className="contact-muted">{t("contacts.noGroups")}</p> : <div className="contact-group-grid">{groups.map((group) => {
              const member = profile.groups.some((current) => current.id === group.id);
              return <label key={group.id}><input type="checkbox" checked={member} disabled={busy !== undefined} onChange={(event) => void toggleGroup(group, event.currentTarget.checked)} /><span><strong>{group.name}</strong><small>{group.description}</small></span></label>;
            })}</div>}
          </DetailSection>
          <DetailSection title={t("contacts.events")} action={<Button tone="ghost" onClick={() => setEventOpen(true)}><Plus aria-hidden="true" />{t("common.add")}</Button>}>
            {profile.events.length === 0 ? <p className="contact-muted">{t("contacts.noEvents")}</p> : <div className="contact-record-list">{profile.events.map((event) => <div key={event.id}>
              <time dateTime={event.date}>{event.date}</time><span><strong>{event.text}</strong><small>{event.source}</small></span>
              <IconButton label={t("common.remove")} onClick={() => void removeEvent(event.id)} disabled={busy !== undefined}><Trash2 aria-hidden="true" /></IconButton>
            </div>)}</div>}
          </DetailSection>
          <DetailSection title={t("contacts.relations")} action={<Button tone="ghost" onClick={() => setRelationEditor({ contact: profile })}><Plus aria-hidden="true" />{t("common.add")}</Button>}>
            {profile.relations.length === 0 ? <p className="contact-muted">{t("contacts.noRelations")}</p> : <div className="contact-record-list">{profile.relations.map((relation) => <div key={relation.id}>
              <ContactAvatar contact={{ kind: relation.relatedKind, displayName: relation.relatedDisplayName }} />
              <span><strong>{relation.relatedDisplayName}</strong><small>{relation.direction === "outgoing" ? `${relation.relation} →` : `← ${relation.relation}`}{relation.note === "" ? "" : ` · ${relation.note}`}</small></span>
              <IconButton label={t("common.edit")} onClick={() => setRelationEditor({ contact: profile, relation })}><Pencil aria-hidden="true" /></IconButton>
              <IconButton label={t("common.remove")} onClick={() => void removeRelation(relation)} disabled={busy !== undefined}><Trash2 aria-hidden="true" /></IconButton>
            </div>)}</div>}
          </DetailSection>
        </>}
      </article>
    </div>

    <ContactEditorDialog open={editor !== undefined} state={editor} busy={busy === "contact-save"} t={t} onClose={() => setEditor(undefined)} onSubmit={submitContact} />
    <IdentityDialog open={identityOpen} busy={busy === "identity-add"} t={t} onClose={() => setIdentityOpen(false)} onSubmit={addIdentity} />
    <EventDialog open={eventOpen} busy={busy === "event-add"} t={t} onClose={() => setEventOpen(false)} onSubmit={addEvent} />
    <RelationDialog controller={controller} open={relationEditor !== undefined} state={relationEditor} busy={busy === "relation-save"} t={t} onClose={() => setRelationEditor(undefined)} onSubmit={saveRelation} />
    <GroupManagerDialog
      controller={controller}
      directory={directory}
      groups={groups}
      open={groupManagerOpen}
      busy={busy}
      t={t}
      run={run}
      onClose={() => setGroupManagerOpen(false)}
      onChanged={() => refresh(profile?.id)}
    />
    <CandidateReviewDialog review={pendingCreate} busy={busy === "contact-save"} t={t} onClose={() => setPendingCreate(undefined)} onOpen={(id) => { setSelectedId(id); setPendingCreate(undefined); setEditor(undefined); }} onCreate={() => void createDespiteCandidates()} />
    <DuplicateDialog pairs={duplicatePairs} busy={busy} t={t} onClose={() => setDuplicatePairs(undefined)} onMerge={confirmMerge} />
    {manualMergeTarget !== undefined && <ContactMergePicker controller={controller} target={manualMergeTarget} t={t}
      onClose={() => { if (mergeConfirmation === undefined) setManualMergeTarget(undefined); }}
      onChoose={(merged) => confirmMerge(manualMergeTarget, merged)} />}
    <Modal open={busy === "system-preview"} title={t("contacts.systemImport")} description={t("contacts.systemImportReading")}
      onClose={() => systemImportRequest.current?.abort()} showClose>
      <div className="modal__actions"><Button onClick={() => systemImportRequest.current?.abort()}>{t("common.cancel")}</Button></div>
    </Modal>
    <ImportDialog preview={importPreview?.preview} source={importPreview?.source} busy={busy === "import-commit"} t={t}
      onClose={() => setImportPreview(undefined)} onCommit={(selections) => void commitImport(selections)} />
    <ImportResultDialog result={importResult?.result} source={importResult?.source} t={t}
      onClose={() => setImportResult(undefined)} onOpen={(contactId) => { setImportResult(undefined); refresh(contactId); }} />
    <ConfirmDialog
      open={deleteContact !== undefined}
      title={t("contacts.deleteTitle")}
      body={t("contacts.deleteBody", { name: deleteContact?.displayName ?? "" })}
      confirm={t("common.delete")}
      busy={busy === "contact-delete"}
      danger
      t={t}
      onClose={() => setDeleteContact(undefined)}
      onConfirm={() => void deleteSelected()}
    />
    <Modal
      danger
      open={mergeConfirmation !== undefined}
      title={t("contacts.mergeTitle")}
      description={t("contacts.mergeBody", { target: mergeConfirmation?.target.displayName ?? "", merged: mergeConfirmation?.merged.displayName ?? "" })}
      dialogRole="alertdialog"
      dismissOnBackdrop={busy !== "contact-merge"}
      restoreFocusFallback={manualMergeTarget === undefined ? undefined : () => mergeButtonRef.current}
      onClose={closeMergeConfirmation}
    >
      {mergeError !== undefined && <ErrorBanner message={mergeError} />}
      <div className="modal__actions">
        <Button disabled={busy === "contact-merge"} onClick={closeMergeConfirmation}>
          {t(mergeError === undefined ? "common.cancel" : "contacts.mergeReviewAgain")}
        </Button>
        <Button tone="danger" disabled={busy !== undefined || mergeError !== undefined} onClick={() => void mergeContacts()}>
          {t(busy === "contact-merge" ? "common.working" : "contacts.merge")}
        </Button>
      </div>
    </Modal>
    <ConfirmDialog
      open={candidateToGrant !== undefined}
      title={t("contacts.syncGrantTitle")}
      body={t("contacts.syncGrantBody", {
        name: candidateToGrant?.displayName ?? "",
        fingerprint: formatFingerprint(candidateToGrant?.fingerprint ?? "")
      })}
      confirm={t("contacts.syncGrant")}
      busy={busy === "sync-grant"}
      t={t}
      onClose={() => setCandidateToGrant(undefined)}
      onConfirm={() => void grantContactSyncCandidate()}
    />
    <ConfirmDialog
      open={peerToRevoke !== undefined}
      title={t("contacts.syncRevokeTitle")}
      body={t("contacts.syncRevokeBody", { name: peerToRevoke?.displayName ?? "" })}
      confirm={t("contacts.syncRevoke")}
      busy={busy === "sync-revoke"}
      danger
      t={t}
      onClose={() => setPeerToRevoke(undefined)}
      onConfirm={() => void revokeContactSyncPeer()}
    />
  </section>;
}

function ContactSyncPanel({ status, error, busy, locale, t, onToggle, onSync, onGrant, onRevoke }: {
  readonly status?: ContactSyncStatusView;
  readonly error?: string;
  readonly busy?: string;
  readonly locale: Locale;
  readonly t: Translator;
  readonly onToggle: () => void;
  readonly onSync: () => void;
  readonly onGrant: (candidate: ContactSyncCandidateView) => void;
  readonly onRevoke: (peer: ContactSyncPeerView) => void;
}): JSX.Element {
  const candidates = status?.candidates.filter((candidate) => !candidate.granted || candidate.keyChanged) ?? [];
  const working = busy?.startsWith("sync-") === true;
  return <section className="contacts-sync-card settings-card" aria-label={t("contacts.syncTitle")}>
    <header className="contacts-sync-card__header">
      <span className="contacts-sync-card__icon"><ShieldCheck aria-hidden="true" /></span>
      <div>
        <strong>{t("contacts.syncTitle")}</strong>
        <span>{t("contacts.syncBody")}</span>
      </div>
      {status === undefined ? <Spinner /> : <span className={cx("contacts-sync-card__phase", `is-${status.phase}`)}>
        {contactSyncPhaseLabel(status.phase, t)}
      </span>}
      <Button onClick={onSync} disabled={status?.available !== true || status.enabled !== true ||
        (status.phase !== "error" && status.onlinePeerCount === 0) || working}>
        <RefreshCw aria-hidden="true" />{status?.phase === "error" ? t("common.retry") : t("contacts.syncNow")}
      </Button>
      <SwitchControl
        aria-label={t("contacts.syncEnable")}
        checked={status?.enabled === true}
        disabled={status === undefined || !status.available || working}
        onChange={onToggle}
      />
    </header>
    {(error !== undefined || status?.errorCode !== undefined || status?.available === false) && <p className="contacts-sync-card__error" role="status">
      {error ?? contactSyncErrorLabel(status?.errorCode, t)}
    </p>}
    {status !== undefined && <>
      <div className="contacts-sync-card__summary">
        <span><small>{t("contacts.syncThisDevice")}</small><code>{formatFingerprint(status.fingerprint)}</code></span>
        <span><small>{t("contacts.syncOnline")}</small><strong>{t("contacts.syncOnlineCount", { count: status.onlinePeerCount })}</strong></span>
        <span><small>{t("contacts.syncLast")}</small><strong>{status.lastSyncAt === undefined
          ? t("contacts.syncNever")
          : t("contacts.syncLastValue", {
            device: status.lastSyncPeerName ?? t("contacts.syncUnknownDevice"),
            date: formatContactDate(status.lastSyncAt, locale)
          })}</strong></span>
        <span><small>{t("contacts.syncRoute")}</small><strong>{status.lastRoute === "lan" ? t("contacts.syncRouteLan") : "—"}</strong></span>
      </div>
      {status.enabled && <div className="contacts-sync-card__columns">
        <div>
          <h3>{t("contacts.syncTrustedDevices")}</h3>
          {status.peers.length === 0 ? <p>{t("contacts.syncNoPeers")}</p> : <div className="contacts-sync-list">
            {status.peers.map((peer) => <article key={peer.peerId}>
              <MonitorSmartphone aria-hidden="true" />
              <span><strong>{peer.displayName}</strong><small>{peer.online ? t("contacts.syncPeerOnline") : t("contacts.syncPeerOffline")} · {peer.state === "active" ? t("contacts.syncPeerActive") : t("contacts.syncPeerPending")}</small><code>{formatFingerprint(peer.fingerprint)}</code></span>
              <Button tone="ghost" onClick={() => onRevoke(peer)} disabled={working}>{t("contacts.syncRevoke")}</Button>
            </article>)}
          </div>}
        </div>
        <div>
          <h3>{t("contacts.syncNearbyDevices")}</h3>
          {candidates.length === 0 ? <p>{t("contacts.syncNoCandidates")}</p> : <div className="contacts-sync-list">
            {candidates.map((candidate) => <article key={`${candidate.nodeId}:${candidate.fingerprint}`} className={cx(candidate.keyChanged && "is-warning")}>
              <MonitorSmartphone aria-hidden="true" />
              <span><strong>{candidate.displayName}</strong><small>{candidate.keyChanged ? t("contacts.syncKeyChanged") : t("contacts.syncCandidateHint")}</small><code>{formatFingerprint(candidate.fingerprint)}</code></span>
              <Button tone="ghost" onClick={() => onGrant(candidate)} disabled={working || candidate.keyChanged}>{t("contacts.syncGrant")}</Button>
            </article>)}
          </div>}
        </div>
      </div>}
    </>}
  </section>;
}

function contactSyncPhaseLabel(phase: ContactSyncStatusView["phase"], t: Translator): string {
  if (phase === "off") return t("contacts.syncPhaseOff");
  if (phase === "waiting") return t("contacts.syncPhaseWaiting");
  if (phase === "syncing") return t("contacts.syncPhaseSyncing");
  if (phase === "upToDate") return t("contacts.syncPhaseUpToDate");
  return t("contacts.syncPhaseError");
}

function contactSyncErrorLabel(error: ContactSyncStatusView["errorCode"], t: Translator): string {
  if (error === "identityUnavailable") return t("contacts.syncErrorIdentity");
  if (error === "peerIdentityChanged") return t("contacts.syncErrorPeerKey");
  if (error === "syncFailed") return t("contacts.syncErrorFailed");
  return t("contacts.syncUnavailable");
}

function formatFingerprint(value: string): string {
  return value.toUpperCase().match(/.{1,4}/gu)?.join(" ") ?? value;
}

function ImportResultDialog({ result, source, t, onClose, onOpen }: {
  readonly result?: ContactVCardImportResultView;
  readonly source?: ContactImportSource;
  readonly t: Translator;
  readonly onClose: () => void;
  readonly onOpen: (contactId: string) => void;
}): JSX.Element {
  return <Modal
    open={result !== undefined}
    title={t(source === "system" ? "contacts.systemImportResultTitle" : "contacts.importResultTitle")}
    description={t("contacts.importResultBody", {
      created: result?.created ?? 0,
      enriched: result?.enriched ?? 0,
      skipped: result?.skipped ?? 0
    })}
    onClose={onClose}
    showClose
  >
    <ul className="contact-import-result" aria-live="polite">
      {result?.entries.map((entry) => {
        const contactId = entry.contactId;
        return <li key={entry.entryId}>
          <span><strong>{entry.displayName}</strong><small>{importOutcomeLabel(entry.outcome, t)}</small>{entry.reason !== undefined && <small className="contact-import-reason">{entry.reason}</small>}</span>
          {contactId !== undefined && <Button tone="ghost" onClick={() => onOpen(contactId)}>{t("contacts.openImported")}</Button>}
        </li>;
      })}
    </ul>
    <div className="modal__actions"><Button tone="primary" onClick={onClose}>{t("common.close")}</Button></div>
  </Modal>;
}

function ContactStat({ value, label }: { readonly value: number; readonly label: string }): JSX.Element {
  return <span><strong>{value}</strong><small>{label}</small></span>;
}

function ContactAvatar({ contact, large = false }: {
  readonly contact: { readonly kind: ContactKindView; readonly displayName: string };
  readonly large?: boolean;
}): JSX.Element {
  return <span className={cx("contact-avatar", large && "contact-avatar--large")} aria-hidden="true">
    {contact.kind === "organization" ? <Building2 /> : contact.displayName.trim().slice(0, 1).toLocaleUpperCase() || <UserRound />}
  </span>;
}

function DetailSection({ title, privateLabel, action, children }: {
  readonly title: string;
  readonly privateLabel?: string;
  readonly action?: JSX.Element;
  readonly children: JSX.Element;
}): JSX.Element {
  return <section className="contact-detail__section"><header><h4>{title}</h4>{privateLabel !== undefined && <em>{privateLabel}</em>}{action}</header>{children}</section>;
}

function ContactEditorDialog({ open, state, busy, t, onClose, onSubmit }: {
  readonly open: boolean;
  readonly state?: ContactEditorState;
  readonly busy: boolean;
  readonly t: Translator;
  readonly onClose: () => void;
  readonly onSubmit: (draft: ContactDraftView | ContactPatchView) => Promise<void>;
}): JSX.Element | null {
  const source = state?.contact;
  const [kind, setKind] = useState<ContactKindView>(source?.kind ?? "person");
  const [name, setName] = useState(source?.displayName ?? "");
  const [aliases, setAliases] = useState(source?.aliases.join(", ") ?? "");
  const [summary, setSummary] = useState(source?.summary ?? "");
  const [narrative, setNarrative] = useState(source?.narrative ?? "");
  const [agentNotes, setAgentNotes] = useState(source?.agentNotes ?? "");
  const [status, setStatus] = useState<ContactStatusView>(source?.status ?? "confirmed");
  const [identityPlatform, setIdentityPlatform] = useState("");
  const [identityValue, setIdentityValue] = useState("");
  useEffect(() => {
    setKind(source?.kind ?? "person");
    setName(source?.displayName ?? "");
    setAliases(source?.aliases.join(", ") ?? "");
    setSummary(source?.summary ?? "");
    setNarrative(source?.narrative ?? "");
    setAgentNotes(source?.agentNotes ?? "");
    setStatus(source?.status ?? "confirmed");
    setIdentityPlatform("");
    setIdentityValue("");
  }, [open, source?.id]);
  if (state === undefined) return null;
  const submit = (event: FormEvent): void => {
    event.preventDefault();
    const normalizedAliases = splitAliases(aliases, name);
    if (state.mode === "create") {
      void onSubmit({
        kind,
        displayName: name.trim(),
        aliases: normalizedAliases,
        summary: summary.trim(),
        narrative: narrative.trim(),
        agentNotes: agentNotes.trim(),
        status,
        source: "manual",
        identities: identityPlatform.trim() === "" || identityValue.trim() === "" ? [] : [{ platform: identityPlatform.trim(), value: identityValue.trim(), label: "", note: "" }]
      });
    } else {
      void onSubmit({ kind, displayName: name.trim(), aliases: normalizedAliases, summary: summary.trim(), narrative: narrative.trim(), agentNotes: agentNotes.trim(), status });
    }
  };
  return <Modal open={open} title={state.mode === "create" ? t("contacts.createTitle") : t("contacts.editTitle")} onClose={onClose} showClose size="large">
    <form className="contact-form" onSubmit={submit}>
      <div className="contact-form__grid">
        <Field label={t("contacts.kind")}><SelectControl value={kind} onChange={(event) => setKind(event.target.value as ContactKindView)}><option value="person">{t("contacts.person")}</option><option value="organization">{t("contacts.organization")}</option></SelectControl></Field>
        <Field label={t("common.status")}><SelectControl value={status} onChange={(event) => setStatus(event.target.value as ContactStatusView)}><option value="confirmed">{t("contacts.confirmed")}</option><option value="pending">{t("contacts.pending")}</option></SelectControl></Field>
        <Field label={t("contacts.displayName")} wide><input required maxLength={200} value={name} onChange={(event) => setName(event.currentTarget.value)} /></Field>
        <Field label={t("contacts.aliasesHint")} wide><input value={aliases} onChange={(event) => setAliases(event.currentTarget.value)} /></Field>
        <Field label={t("contacts.summary")} wide><textarea rows={2} value={summary} onChange={(event) => setSummary(event.currentTarget.value)} /></Field>
        <Field label={t("contacts.narrative")} wide><textarea rows={4} value={narrative} onChange={(event) => setNarrative(event.currentTarget.value)} /></Field>
        <Field label={`${t("contacts.agentNotes")} · ${t("contacts.private")}`} wide><textarea rows={3} value={agentNotes} onChange={(event) => setAgentNotes(event.currentTarget.value)} /></Field>
        {state.mode === "create" && <><Field label={t("contacts.identityPlatform")}><input value={identityPlatform} placeholder="email" onChange={(event) => setIdentityPlatform(event.currentTarget.value)} /></Field><Field label={t("contacts.identityValue")}><input value={identityValue} onChange={(event) => setIdentityValue(event.currentTarget.value)} /></Field></>}
      </div>
      <div className="modal__actions"><Button onClick={onClose}>{t("common.cancel")}</Button><Button tone="primary" type="submit" disabled={busy || name.trim() === ""}>{busy ? t("common.working") : t("common.save")}</Button></div>
    </form>
  </Modal>;
}

function IdentityDialog({ open, busy, t, onClose, onSubmit }: {
  readonly open: boolean; readonly busy: boolean; readonly t: Translator; readonly onClose: () => void;
  readonly onSubmit: (input: ContactIdentityInputView) => Promise<void>;
}): JSX.Element {
  const [platform, setPlatform] = useState("");
  const [value, setValue] = useState("");
  const [label, setLabel] = useState("");
  const [note, setNote] = useState("");
  useEffect(() => { if (open) { setPlatform(""); setValue(""); setLabel(""); setNote(""); } }, [open]);
  return <Modal open={open} title={t("contacts.addIdentity")} onClose={onClose} showClose>
    <form className="contact-form" onSubmit={(event) => { event.preventDefault(); void onSubmit({ platform: platform.trim(), value: value.trim(), label: label.trim(), note: note.trim() }); }}>
      <Field label={t("contacts.identityPlatform")}><input required value={platform} placeholder="email" onChange={(event) => setPlatform(event.currentTarget.value)} /></Field>
      <Field label={t("contacts.identityValue")}><input required value={value} onChange={(event) => setValue(event.currentTarget.value)} /></Field>
      <Field label={t("contacts.identityLabel")}><input value={label} onChange={(event) => setLabel(event.currentTarget.value)} /></Field>
      <Field label={t("contacts.note")}><textarea rows={2} value={note} onChange={(event) => setNote(event.currentTarget.value)} /></Field>
      <div className="modal__actions"><Button onClick={onClose}>{t("common.cancel")}</Button><Button tone="primary" type="submit" disabled={busy || platform.trim() === "" || value.trim() === ""}>{t("common.add")}</Button></div>
    </form>
  </Modal>;
}

function EventDialog({ open, busy, t, onClose, onSubmit }: {
  readonly open: boolean; readonly busy: boolean; readonly t: Translator; readonly onClose: () => void;
  readonly onSubmit: (input: ContactEventInputView) => Promise<void>;
}): JSX.Element {
  const [date, setDate] = useState("");
  const [text, setText] = useState("");
  const [source, setSource] = useState("");
  useEffect(() => { if (open) { setDate(""); setText(""); setSource(""); } }, [open]);
  return <Modal open={open} title={t("contacts.addEvent")} onClose={onClose} showClose>
    <form className="contact-form" onSubmit={(event) => { event.preventDefault(); void onSubmit({ date, text: text.trim(), source: source.trim() }); }}>
      <Field label={t("contacts.eventDate")}><input required type="text" maxLength={10}
        pattern="[0-9]{4}-(0[1-9]|1[0-2])(-(0[1-9]|[12][0-9]|3[01]))?"
        placeholder={t("contacts.eventDateFormat")} value={date} onChange={(event) => setDate(event.currentTarget.value)} /></Field>
      <Field label={t("contacts.eventText")}><input required value={text} onChange={(event) => setText(event.currentTarget.value)} /></Field>
      <Field label={t("common.source")}><input value={source} onChange={(event) => setSource(event.currentTarget.value)} /></Field>
      <div className="modal__actions"><Button onClick={onClose}>{t("common.cancel")}</Button><Button tone="primary" type="submit" disabled={busy || date === "" || text.trim() === ""}>{t("common.add")}</Button></div>
    </form>
  </Modal>;
}

function RelationDialog({ controller, open, state, busy, t, onClose, onSubmit }: {
  readonly controller: AppController; readonly open: boolean; readonly state?: RelationEditorState; readonly busy: boolean; readonly t: Translator;
  readonly onClose: () => void; readonly onSubmit: (toContactId: string, relation: string, note: string) => Promise<void>;
}): JSX.Element | null {
  const [query, setQuery] = useState("");
  const [results, setResults] = useState<readonly ContactSummaryView[]>([]);
  const [targetId, setTargetId] = useState("");
  const [relation, setRelation] = useState("");
  const [note, setNote] = useState("");
  const controllerRef = useRef(controller);
  controllerRef.current = controller;
  const contactId = state?.contact.id;
  const editing = state?.relation !== undefined;
  useEffect(() => {
    setQuery("");
    setResults([]);
    setTargetId(state?.relation?.relatedContactId ?? "");
    setRelation(state?.relation?.relation ?? "");
    setNote(state?.relation?.note ?? "");
  }, [open, state?.relation?.id]);
  useEffect(() => {
    if (!open || contactId === undefined || editing || query.trim() === "") return;
    const abort = new AbortController();
    const timer = window.setTimeout(() => {
      void controllerRef.current.listContacts({ query: query.trim(), pageSize: 20 }, abort.signal).then((page) => {
        if (!abort.signal.aborted) setResults(page.contacts.filter((contact) => contact.id !== contactId));
      }).catch(() => { if (!abort.signal.aborted) setResults([]); });
    }, 180);
    return () => { window.clearTimeout(timer); abort.abort(); };
  }, [open, query, contactId, editing]);
  if (state === undefined) return null;
  return <Modal open={open} title={state.relation === undefined ? t("contacts.addRelation") : t("contacts.editRelation")} onClose={onClose} showClose>
    <form className="contact-form" onSubmit={(event) => { event.preventDefault(); void onSubmit(targetId, relation.trim(), note.trim()); }}>
      {state.relation === undefined ? <>
        <Field label={t("contacts.relatedContact")}><input value={query} placeholder={t("contacts.searchPlaceholder")} onChange={(event) => { setQuery(event.currentTarget.value); setTargetId(""); }} /></Field>
        <div className="contact-target-results">{results.map((contact) => <button type="button" className={targetId === contact.id ? "is-active" : ""} key={contact.id} onClick={() => { setTargetId(contact.id); setQuery(contact.displayName); }}><ContactAvatar contact={contact} /><span>{contact.displayName}</span></button>)}</div>
      </> : <p className="contact-selected-target"><Link2 aria-hidden="true" />{state.relation.relatedDisplayName}</p>}
      <Field label={t("contacts.relationType")}><input required value={relation} placeholder={t("contacts.relationExample")} onChange={(event) => setRelation(event.currentTarget.value)} /></Field>
      <Field label={t("contacts.note")}><textarea rows={2} value={note} onChange={(event) => setNote(event.currentTarget.value)} /></Field>
      <div className="modal__actions"><Button onClick={onClose}>{t("common.cancel")}</Button><Button tone="primary" type="submit" disabled={busy || targetId === "" || relation.trim() === ""}>{t("common.save")}</Button></div>
    </form>
  </Modal>;
}

function GroupManagerDialog({ controller, directory, groups, open, busy, t, run, onClose, onChanged }: {
  readonly controller: AppController;
  readonly directory?: ContactDirectoryView;
  readonly groups: readonly ContactGroupView[];
  readonly open: boolean;
  readonly busy?: string;
  readonly t: Translator;
  readonly run: <T>(key: string, action: () => Promise<T>) => Promise<T | undefined>;
  readonly onClose: () => void;
  readonly onChanged: () => void;
}): JSX.Element {
  const [editing, setEditing] = useState<ContactGroupView>();
  const [name, setName] = useState("");
  const [description, setDescription] = useState("");
  const [removing, setRemoving] = useState<ContactGroupView>();
  const reset = (): void => { setEditing(undefined); setName(""); setDescription(""); };
  const save = async (event: FormEvent): Promise<void> => {
    event.preventDefault();
    if (directory === undefined) return;
    const result = editing === undefined
      ? await run("group-save", () => controller.createContactGroup(directory.revision, name.trim(), description.trim()))
      : await run("group-save", () => controller.updateContactGroup(editing.id, editing.revision, name.trim(), description.trim()));
    if (result !== undefined) { reset(); onChanged(); }
  };
  const remove = async (): Promise<void> => {
    if (removing === undefined) return;
    const result = await run("group-delete", () => controller.deleteContactGroup(removing.id, removing.revision));
    if (result !== undefined) { setRemoving(undefined); onChanged(); }
  };
  return <>
    <Modal open={open} title={t("contacts.manageGroups")} onClose={onClose} showClose size="large">
      <div className="contact-group-manager">
        <div className="contact-record-list">{groups.length === 0 ? <p className="contact-muted">{t("contacts.noGroups")}</p> : groups.map((group) => <div key={group.id}>
          <span><strong>{group.name}</strong><small>{group.description || t("contacts.members", { count: group.memberCount })}</small></span>
          <IconButton label={t("common.edit")} onClick={() => { setEditing(group); setName(group.name); setDescription(group.description); }}><Pencil aria-hidden="true" /></IconButton>
          <IconButton label={t("common.delete")} onClick={() => setRemoving(group)}><Trash2 aria-hidden="true" /></IconButton>
        </div>)}</div>
        <form className="contact-form contact-group-manager__form" onSubmit={(event) => void save(event)}>
          <h4>{editing === undefined ? t("contacts.createGroup") : t("contacts.editGroup")}</h4>
          <Field label={t("contacts.groupName")}><input required value={name} onChange={(event) => setName(event.currentTarget.value)} /></Field>
          <Field label={t("contacts.groupDescription")}><textarea rows={3} value={description} onChange={(event) => setDescription(event.currentTarget.value)} /></Field>
          <div className="modal__actions">{editing !== undefined && <Button onClick={reset}>{t("common.cancel")}</Button>}<Button tone="primary" type="submit" disabled={busy !== undefined || name.trim() === ""}>{t("common.save")}</Button></div>
        </form>
      </div>
    </Modal>
    <ConfirmDialog open={removing !== undefined} title={t("contacts.deleteGroupTitle")} body={t("contacts.deleteGroupBody", { name: removing?.name ?? "" })} confirm={t("common.delete")} busy={busy === "group-delete"} danger t={t} onClose={() => setRemoving(undefined)} onConfirm={() => void remove()} />
  </>;
}

function CandidateReviewDialog({ review, busy, t, onClose, onOpen, onCreate }: {
  readonly review?: PendingCreateReview; readonly busy: boolean; readonly t: Translator; readonly onClose: () => void;
  readonly onOpen: (id: string) => void; readonly onCreate: () => void;
}): JSX.Element {
  return <Modal open={review !== undefined} title={t("contacts.similarTitle")} description={t("contacts.similarBody")} onClose={onClose} showClose>
    <div className="contact-candidate-list">{review?.candidates.map((candidate) => <div key={candidate.contactId}><ContactAvatar contact={candidate} /><span><strong>{candidate.displayName}</strong><small>{candidate.summary || contactKindLabel(candidate.kind, t)}</small></span><Button onClick={() => onOpen(candidate.contactId)}>{t("common.open")}</Button></div>)}</div>
    <div className="modal__actions"><Button onClick={onClose}>{t("common.cancel")}</Button><Button tone="primary" disabled={busy} onClick={onCreate}>{t("contacts.createSeparate")}</Button></div>
  </Modal>;
}

function DuplicateDialog({ pairs, busy, t, onClose, onMerge }: {
  readonly pairs?: readonly ContactDuplicatePairView[]; readonly busy?: string; readonly t: Translator; readonly onClose: () => void;
  readonly onMerge: (target: ContactSummaryView, merged: ContactSummaryView) => void;
}): JSX.Element {
  return <Modal open={pairs !== undefined} title={t("contacts.duplicatesTitle")} description={t("contacts.duplicatesBody")} onClose={onClose} showClose size="large">
    {pairs?.length === 0 ? <p className="contact-muted">{t("contacts.noDuplicates")}</p> : <div className="contact-duplicate-list">{pairs?.map((pair) => <div key={`${pair.first.id}:${pair.second.id}`}>
      <ContactCandidateSummary contact={pair.first} t={t} />
      <span className="contact-duplicate-list__divider">↔</span>
      <ContactCandidateSummary contact={pair.second} t={t} />
      <div><Button disabled={busy !== undefined} onClick={() => onMerge(pair.first, pair.second)}>{t("contacts.keepNamed", { name: pair.first.displayName })}</Button><Button disabled={busy !== undefined} onClick={() => onMerge(pair.second, pair.first)}>{t("contacts.keepNamed", { name: pair.second.displayName })}</Button></div>
    </div>)}</div>}
  </Modal>;
}

const MERGE_PICKER_PAGE_SIZE = 20;

function ContactMergePicker({ controller, target, t, onClose, onChoose }: {
  readonly controller: AppController; readonly target: ContactSummaryView; readonly t: Translator;
  readonly onClose: () => void; readonly onChoose: (contact: ContactSummaryView) => void;
}): JSX.Element {
  const searchInput = useRef<HTMLInputElement>(null);
  const [query, setQuery] = useState("");
  const [request, setRequest] = useState({ query: "", offset: 0 });
  const [result, setResult] = useState<{ request: typeof request; page?: ContactListPageView; error?: string }>();
  const latest = useRef({ controller, t });
  latest.current = { controller, t };

  useEffect(() => {
    const abort = new AbortController();
    void latest.current.controller.listContacts({
      ...(request.query === "" ? {} : { query: request.query }),
      pageSize: MERGE_PICKER_PAGE_SIZE,
      pageOffset: request.offset
    }, abort.signal).then((page) => {
      if (!abort.signal.aborted) setResult({ request, page });
    }).catch((reason: unknown) => {
      if (!abort.signal.aborted) setResult({ request, error: errorMessage(reason, latest.current.t("contacts.loadFailed")) });
    });
    return () => abort.abort();
  }, [request]);

  const current = result?.request === request ? result : undefined;
  const candidates = current?.page?.contacts.filter(({ id }) => id !== target.id) ?? [];
  const nextOffset = current?.page?.nextPageOffset;
  return <Modal open title={t("contacts.mergePickerTitle")} description={t("contacts.mergePickerBody", { target: target.displayName })}
    initialFocus={() => searchInput.current} onClose={onClose} showClose>
    <div className="contact-merge-picker">
      <form className="contacts-search" onSubmit={(event) => { event.preventDefault(); setRequest({ query: query.trim(), offset: 0 }); }}>
        <Search aria-hidden="true" />
        <input ref={searchInput} type="search" value={query} maxLength={256} aria-label={t("contacts.mergeSearch")}
          placeholder={t("contacts.searchPlaceholder")} onChange={(event) => setQuery(event.currentTarget.value)} />
        <Button type="submit" tone="ghost">{t("common.search")}</Button>
      </form>
      {current === undefined && <p className="contact-muted" role="status">{t("common.loading")}</p>}
      {current?.error !== undefined && <ErrorBanner message={current.error} onRetry={() => setRequest({ ...request })} />}
      {current?.page !== undefined && candidates.length === 0 && <p className="contact-muted" role="status">{t("contacts.empty")}</p>}
      <div className="contact-target-results" aria-busy={current === undefined}>
        {candidates.map((candidate) => <button key={candidate.id} type="button" onClick={() => onChoose(candidate)}>
          <ContactCandidateSummary contact={candidate} t={t} />
        </button>)}
      </div>
      <div className="modal__actions">
        <Button disabled={request.offset === 0 || current === undefined}
          onClick={() => setRequest({ ...request, offset: Math.max(0, request.offset - MERGE_PICKER_PAGE_SIZE) })}>{t("common.previous")}</Button>
        <Button disabled={nextOffset === undefined}
          onClick={() => { if (nextOffset !== undefined) setRequest({ ...request, offset: nextOffset }); }}>{t("common.next")}</Button>
      </div>
    </div>
  </Modal>;
}

function ContactCandidateSummary({ contact, t }: { readonly contact: ContactSummaryView; readonly t: Translator }): JSX.Element {
  return <span className="contact-candidate-summary"><ContactAvatar contact={contact} /><span><strong>{contact.displayName}</strong><small>{contact.summary || contactKindLabel(contact.kind, t)}</small></span></span>;
}

export interface ContactImportSelection {
  readonly entryId: string;
  readonly decision: ContactVCardImportDecisionKindView;
  readonly target?: string;
  readonly organizationDecision?: ContactVCardImportDecisionKindView;
  readonly organizationTarget?: string;
}

function ImportDialog({ preview, source, busy, t, onClose, onCommit }: {
  readonly preview?: ContactVCardImportPreviewView; readonly source?: ContactImportSource;
  readonly busy: boolean; readonly t: Translator; readonly onClose: () => void;
  readonly onCommit: (selections: readonly ContactImportSelection[]) => void;
}): JSX.Element {
  const [selections, setSelections] = useState<readonly ContactImportSelection[]>([]);
  useEffect(() => {
    setSelections(preview?.entries.map(defaultImportSelection) ?? []);
  }, [preview?.previewId]);
  const update = (entryId: string, patch: Partial<ContactImportSelection>): void => {
    setSelections((current) => current.map((selection) => selection.entryId === entryId ? { ...selection, ...patch } : selection));
  };
  const valid = preview !== undefined && preview.entries.every((entry) => importSelectionValid(entry, selections.find((selection) => selection.entryId === entry.entryId)));
  return <Modal open={preview !== undefined} title={t(source === "system" ? "contacts.systemImportTitle" : "contacts.importTitle")}
    description={t("contacts.importBody", { count: (preview?.entries.length ?? 0) + (preview?.rejectedEntries?.length ?? 0) })} onClose={onClose} showClose size="large">
    <div className="contact-import-list">{preview?.rejectedEntries?.map((entry) => <article key={entry.entryId}>
      <header><span><strong>{entry.displayName}</strong><small>{t("contacts.importRejected")}</small></span></header>
      <p className="contact-import-reason">{entry.reason}</p>
    </article>)}{preview?.entries.map((entry) => {
      const selection = selections.find((candidate) => candidate.entryId === entry.entryId) ?? defaultImportSelection(entry);
      return <article key={entry.entryId}>
        <header><ContactAvatar contact={entry.contact} /><span><strong>{entry.contact.displayName}</strong><small>{importDispositionLabel(entry, t)}</small></span></header>
        <div className="contact-import-list__decision">
          <Field label={t("contacts.importAction")}><SelectControl value={selection.decision} onChange={(event) => update(entry.entryId, { decision: event.target.value as ContactVCardImportDecisionKindView, target: undefined })}>
            <option value="create">{t("contacts.importCreate")}</option><option value="merge">{t("contacts.importMerge")}</option><option value="skip">{t("contacts.importSkip")}</option>
          </SelectControl></Field>
          {selection.decision === "merge" && <Field label={t("contacts.mergeTarget")}><SelectControl value={selection.target ?? ""} required onChange={(event) => update(entry.entryId, { target: event.target.value })}>
            <option value="" disabled>{t("contacts.chooseTarget")}</option>
            {entry.existingContactId !== undefined && <option value={`contact:${entry.existingContactId}`}>{t("contacts.existingExact")}</option>}
            {entry.existingEntryId !== undefined && <option value={`entry:${entry.existingEntryId}`}>{t("contacts.previousEntry")}</option>}
            {entry.candidates.map((candidate) => <option key={candidate.contactId} value={`contact:${candidate.contactId}`}>{candidate.displayName}</option>)}
            {entry.similarEntryIds.map((id) => <option key={id} value={`entry:${id}`}>{t("contacts.importedEntry", { id })}</option>)}
          </SelectControl></Field>}
          {entry.organizationCandidates.length > 0 && selection.decision !== "skip" && <>
            <Field label={t("contacts.organizationAction")}><SelectControl value={selection.organizationDecision ?? "skip"} onChange={(event) => update(entry.entryId, { organizationDecision: event.target.value as ContactVCardImportDecisionKindView, organizationTarget: undefined })}>
              <option value="create">{t("contacts.importCreate")}</option><option value="merge">{t("contacts.importMerge")}</option><option value="skip">{t("contacts.importSkip")}</option>
            </SelectControl></Field>
            {selection.organizationDecision === "merge" && <Field label={t("contacts.mergeTarget")}><SelectControl value={selection.organizationTarget ?? ""} onChange={(event) => update(entry.entryId, { organizationTarget: event.target.value })}>
              <option value="" disabled>{t("contacts.chooseTarget")}</option>{entry.organizationCandidates.map((candidate) => <option key={candidate.contactId} value={`contact:${candidate.contactId}`}>{candidate.displayName}</option>)}
            </SelectControl></Field>}
          </>}
        </div>
        {(entry.groups.length > 0 || entry.organizationName !== undefined) && <footer>{entry.organizationName !== undefined && <span>{entry.organizationName}{entry.title === undefined ? "" : ` · ${entry.title}`}</span>}{entry.groups.map((group) => <span key={group}>{group}</span>)}</footer>}
      </article>;
    })}</div>
    <div className="modal__actions"><Button onClick={onClose}>{t("common.cancel")}</Button><Button tone="primary" disabled={busy || !valid} onClick={() => onCommit(selections)}>{busy ? t("common.working") : t("contacts.importCommit")}</Button></div>
  </Modal>;
}

function ConfirmDialog({ open, title, body, confirm, busy, danger = false, t, onClose, onConfirm }: {
  readonly open: boolean; readonly title: string; readonly body: string; readonly confirm: string; readonly busy: boolean; readonly danger?: boolean;
  readonly t: Translator; readonly onClose: () => void; readonly onConfirm: () => void;
}): JSX.Element {
  return <Modal danger={danger} open={open} title={title} description={body} onClose={onClose} dialogRole="alertdialog">
    <div className="modal__actions"><Button onClick={onClose}>{t("common.cancel")}</Button><Button tone={danger ? "danger" : "primary"} disabled={busy} onClick={onConfirm}>{busy ? t("common.working") : confirm}</Button></div>
  </Modal>;
}

function Field({ label, wide = false, children }: { readonly label: string; readonly wide?: boolean; readonly children: JSX.Element }): JSX.Element {
  return <label className={cx("contact-field", wide && "contact-field--wide")}><span>{label}</span>{children}</label>;
}

function splitAliases(value: string, displayName: string): readonly string[] {
  const seen = new Set<string>([displayName.trim().toLocaleLowerCase()]);
  return value.split(/[,;\n]/u).map((entry) => entry.trim()).filter((entry) => {
    const key = entry.toLocaleLowerCase();
    if (entry === "" || seen.has(key)) return false;
    seen.add(key);
    return true;
  }).slice(0, 20);
}

function contactKindLabel(kind: ContactKindView, t: Translator): string {
  return kind === "organization" ? t("contacts.organization") : t("contacts.person");
}

function contactStatusLabel(status: ContactStatusView, t: Translator): string {
  return status === "pending" ? t("contacts.pending") : t("contacts.confirmed");
}

function contactSourceLabel(source: ContactProfileView["source"], t: Translator): string {
  if (source === "agent") return t("contacts.sourceAgent");
  if (source === "import") return t("contacts.sourceImport");
  return t("contacts.sourceManual");
}

function formatContactDate(value: number, locale: Locale): string {
  return new Intl.DateTimeFormat(locale === "en-XA" ? "en" : locale, { dateStyle: "medium" }).format(value);
}

function errorMessage(reason: unknown, fallback: string): string {
  return reason instanceof Error && reason.message.trim() !== "" ? reason.message : fallback;
}

function downloadText(text: string, fileName: string, type: string, ownerDocument: Document): void {
  const ownerWindow = ownerDocument.defaultView ?? window;
  const blob = new ownerWindow.Blob([text], { type });
  const url = ownerWindow.URL.createObjectURL(blob);
  const anchor = ownerDocument.createElement("a");
  anchor.href = url;
  anchor.download = fileName;
  anchor.style.display = "none";
  ownerDocument.body.append(anchor);
  anchor.click();
  anchor.remove();
  ownerWindow.setTimeout(() => ownerWindow.URL.revokeObjectURL(url), 0);
}

function defaultImportSelection(entry: ContactVCardImportPreviewEntryView): ContactImportSelection {
  const target = entry.existingContactId !== undefined
    ? `contact:${entry.existingContactId}`
    : entry.existingEntryId !== undefined
      ? `entry:${entry.existingEntryId}`
      : undefined;
  return {
    entryId: entry.entryId,
    decision: entry.disposition === "autoEnrich" ? "merge" : entry.disposition === "create" ? "create" : "skip",
    ...(target === undefined ? {} : { target }),
    ...(entry.organizationCandidates.length === 0 ? {} : { organizationDecision: "skip" })
  };
}

function importSelectionValid(entry: ContactVCardImportPreviewEntryView, selection: ContactImportSelection | undefined): boolean {
  if (selection === undefined || selection.decision === "merge" && selection.target === undefined) return false;
  return entry.organizationCandidates.length === 0
    || selection.decision === "skip"
    || selection.organizationDecision !== undefined
      && (selection.organizationDecision !== "merge" || selection.organizationTarget !== undefined);
}

function importDispositionLabel(entry: ContactVCardImportPreviewEntryView, t: Translator): string {
  if (entry.disposition === "autoEnrich") return t("contacts.importExactMatch");
  if (entry.disposition === "needsReview") return t("contacts.importNeedsReview");
  return t("contacts.importNew");
}

function importOutcomeLabel(outcome: ContactVCardImportResultView["entries"][number]["outcome"], t: Translator): string {
  if (outcome === "created") return t("contacts.importOutcomeCreated");
  if (outcome === "enriched") return t("contacts.importOutcomeEnriched");
  return t("contacts.importOutcomeSkipped");
}

export async function contactImportDecisions(
  controller: Pick<AppController, "getContact">,
  preview: ContactVCardImportPreviewView,
  selections: readonly ContactImportSelection[],
  signal?: AbortSignal
): Promise<readonly ContactVCardImportDecisionView[]> {
  const byEntry = new Map(selections.map((selection) => [selection.entryId, selection]));
  const revisions = new Map<string, bigint>();
  const contactTargets = new Set<string>();
  for (const selection of selections) {
    for (const target of [selection.target, selection.organizationTarget]) {
      if (target?.startsWith("contact:") === true) contactTargets.add(target.slice("contact:".length));
    }
  }
  await Promise.all([...contactTargets].map(async (id) => revisions.set(id, (await controller.getContact(id, signal)).revision)));
  return preview.entries.map((entry) => {
    const selection = byEntry.get(entry.entryId) ?? defaultImportSelection(entry);
    const target = importTarget(selection.target, revisions);
    const organizationTarget = organizationImportTarget(selection.organizationTarget, revisions);
    return {
      entryId: entry.entryId,
      decision: selection.decision,
      ...target,
      confirmedNameCandidateIds: selection.decision === "create" ? entry.candidates.map((candidate) => candidate.contactId) : [],
      ...(selection.decision === "skip" || entry.organizationCandidates.length === 0 ? {} : {
        organizationDecision: selection.organizationDecision ?? "skip",
        ...organizationTarget,
        confirmedOrganizationCandidateIds: selection.organizationDecision === "create"
          ? entry.organizationCandidates.map((candidate) => candidate.contactId)
          : []
      })
    };
  });
}

function importTarget(value: string | undefined, revisions: ReadonlyMap<string, bigint>): Pick<ContactVCardImportDecisionView,
  "targetContactId" | "expectedTargetRevision" | "targetEntryId"> {
  if (value === undefined) return {};
  if (value.startsWith("entry:")) return { targetEntryId: value.slice("entry:".length) };
  const id = value.slice("contact:".length);
  return { targetContactId: id, expectedTargetRevision: revisions.get(id) };
}

function organizationImportTarget(value: string | undefined, revisions: ReadonlyMap<string, bigint>): Pick<ContactVCardImportDecisionView,
  "organizationTargetContactId" | "expectedOrganizationTargetRevision" | "organizationTargetEntryId"> {
  if (value === undefined) return {};
  if (value.startsWith("entry:")) return { organizationTargetEntryId: value.slice("entry:".length) };
  const id = value.slice("contact:".length);
  return { organizationTargetContactId: id, expectedOrganizationTargetRevision: revisions.get(id) };
}
