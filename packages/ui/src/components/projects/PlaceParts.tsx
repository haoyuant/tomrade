import type { ReactNode } from "react";
import { Icon } from "~/components/icons";
import { Eyebrow } from "~/components/ui/atoms";
import { agoLabel } from "~/lib/domain";
import { useI18n } from "~/lib/i18n";
import { PLACE_LOOK, type Place, type PlaceKind } from "~/lib/places";

/** The word for where one of the project's three things stands, with its shape before it. */
export function PlaceStatus({ place, when }: { place: Place; when?: number | null }) {
  const { t } = useI18n();
  const look = PLACE_LOOK[place.state];
  return (
    <span className={`place-state is-${look.tone}`} data-state={place.state}>
      {look.icon && <Icon name={look.icon} size={13} />}
      {place.state === "synced" && when ? t("places.stateSyncedAgo", { when: agoLabel(when) }) : t(look.label)}
    </span>
  );
}

/** One side of a place, this computer or the remote. */
export function PlaceSide({ side, children }: { side: "here" | "remote"; children: ReactNode }) {
  const { t } = useI18n();
  return (
    <div className="stack-2" data-side={side}>
      <Eyebrow>{t(side === "here" ? "places.columnHere" : "places.columnRemote")}</Eyebrow>
      {children}
    </div>
  );
}

/** No remote: the two ways on, a remote or the person's word that none is wanted. */
export function NoRemote({ kind, local, disabled, onChoose, onKeep }: { kind: PlaceKind; local: boolean; disabled: boolean; onChoose: () => void; onKeep: () => void }) {
  const { t } = useI18n();
  return (
    <div className={`cfg-row place-none${local ? "" : " is-open"}`} data-local={local}>
      <span className="cfg-name">
        <PlaceStatus place={{ kind, state: local ? "local" : "unset" }} />
      </span>
      <button type="button" className="btn btn-secondary place-choose" disabled={disabled} onClick={onChoose}>
        {t("places.chooseRemote")}
      </button>
      {!local && (
        <button type="button" className="btn btn-ghost place-keep" disabled={disabled} onClick={onKeep}>
          {t("places.keepLocal")}
        </button>
      )}
    </div>
  );
}

/** What few people touch, folded under one line that says what is in it. */
export function PlaceMore({ kind, open, children }: { kind: PlaceKind; open?: boolean; children: ReactNode }) {
  const { t } = useI18n();
  return (
    <details className="place-more" data-more={kind} open={open}>
      <summary>
        <Icon name="i-chev" size={12} />
        {t(`places.more_${kind}`)}
      </summary>
      <div className="place-more__body">{children}</div>
    </details>
  );
}
