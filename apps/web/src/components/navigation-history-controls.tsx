import { type Child, type MaybeAccessor, read } from "@stoa/view";
import { text } from "@/i18n/text";
import { drawerHeaderActionClass } from "@/ui/drawer";
import { IconButton } from "@/ui/icon-button";
import { ArrowLeft, ArrowRight } from "@/ui/icons";
import { Tooltip } from "@/ui/tooltip";
import type { HistoryDestination } from "../navigation-history";

/** Back and forward: the rail header's 28px actions, or with `mobile` the drawer's 48px ones. */
export function NavigationHistoryControls(props: {
  back?: MaybeAccessor<HistoryDestination | undefined>;
  forward?: MaybeAccessor<HistoryDestination | undefined>;
  go: (direction: -1 | 1) => void;
  titleForLocation: (location: HistoryDestination) => string;
  mobile?: boolean;
  backOnly?: boolean;
}): Child {
  const back = () => read(props.back);
  const forward = () => read(props.forward);
  return (
    <nav
      class={props.mobile ? "flex shrink-0 items-center" : "flex shrink-0 items-center gap-1"}
      aria-label={text("shell.history.label")}
    >
      <HistoryButton
        label={text("shell.history.back")}
        location={back}
        titleForLocation={props.titleForLocation}
        mobile={props.mobile}
        onClick={() => props.go(-1)}
      >
        <ArrowLeft />
      </HistoryButton>
      {props.backOnly ? null : (
        <HistoryButton
          label={text("shell.history.forward")}
          location={forward}
          titleForLocation={props.titleForLocation}
          mobile={props.mobile}
          onClick={() => props.go(1)}
        >
          <ArrowRight />
        </HistoryButton>
      )}
    </nav>
  );
}

function HistoryButton(props: {
  label: string;
  location: () => HistoryDestination | undefined;
  titleForLocation: (location: HistoryDestination) => string;
  mobile?: boolean;
  onClick: () => void;
  children: Child;
}): Child {
  return (
    <Tooltip
      content={() => {
        const location = props.location();
        return location ? `${props.label} · ${props.titleForLocation(location)}` : props.label;
      }}
    >
      {(trigger) => (
        <IconButton
          label={props.label}
          ref={trigger.ref}
          disabled={() => !props.location()}
          // The workspace drawer's 48px actions, or the rail header's 28px ones.
          size={props.mobile ? "icon" : "icon-sm"}
          class={props.mobile ? drawerHeaderActionClass : undefined}
          onClick={props.onClick}
        >
          {props.children}
        </IconButton>
      )}
    </Tooltip>
  );
}
