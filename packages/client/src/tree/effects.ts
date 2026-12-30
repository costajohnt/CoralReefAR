// packages/client/src/tree/effects.ts
import type { PublicTreePolyp, TreeVariant } from '@reef/shared';
import type { ShapePicker } from '../ui/shapePicker.js';
import type { TreePlacement } from './placement.js';
import type { TreeState, TreeAction } from './state.js';
import { resetTree, submitTreePolyp, deleteTreePolyp } from './api.js';

export interface EffectsDeps {
  placement: TreePlacement;
  picker: ShapePicker<TreeVariant>;
  hintEl: HTMLElement;
  verb: 'Click' | 'Tap';
  current: () => TreeState;
  /** Called by async callbacks inside effects to drive state transitions. */
  dispatch: (action: TreeAction) => void;
  // Our own changes, shown without waiting for the socket.
  add: (polyp: PublicTreePolyp) => void;
  remove: (id: number) => void;
  /** Clear the tree and show what the server left. */
  reset: (polyps: PublicTreePolyp[]) => void;
}

export interface Effects {
  /**
   * Fire side effects for a state transition. `action` is included because
   * some transitions (notably `submitting → idle` and `resetting → idle`) can
   * arrive via different actions and need different UI behavior:
   *   - submitting → idle via COMMIT_RESOLVED: success hint
   *   - submitting → idle via TREE_RESET_EXTERNAL: reset hint
   *   - resetting → idle via RESET_RESOLVED: success hint
   *   - resetting → idle via RESET_REJECTED: error hint (already set in reject callback)
   */
  apply(prev: TreeState, next: TreeState, action: TreeAction): void;
}

export function createEffects(deps: EffectsDeps): Effects {
  let latest = 0;
  /**
   * Call when sending a request. The result says whether the page still waits
   * for that request: a reset may end the wait and another request may start,
   * and a late answer must not settle that one.
   */
  const startWaiting = (kind: TreeState['kind']): (() => boolean) => {
    const id = ++latest;
    return () => id === latest && deps.current().kind === kind;
  };

  return {
    apply(prev: TreeState, next: TreeState, action: TreeAction): void {
      // However a submit ends, the buttons come back.
      if (prev.kind === 'submitting' && next.kind !== 'submitting') deps.picker.setSubmitting(false);

      // Entering placing from elsewhere, or changing slot/variant/seed/color
      // within placing → re-show the ghost and refresh indicators hint.
      if (
        next.kind === 'placing' &&
        (prev.kind !== 'placing' || hasPlacingIdentityChanged(prev, next))
      ) {
        const { variant, colorKey } = next.picker;
        const ghost = deps.placement.showGhost(
          variant,
          next.seed,
          colorKey,
          next.parentId,
          next.attachIndex,
          next.yawRad,
        );
        deps.dispatch({ type: ghost ? 'PLACEMENT_OK' : 'PLACEMENT_BLOCKED' });
        deps.picker.setCommittable(ghost !== null);
        // After a failed Grow the hint says why; leave it.
        if (action.type === 'COMMIT_REJECTED') return;
        if (ghost) {
          deps.hintEl.textContent = `Happy with it? ${deps.verb} Grow.`;
        } else {
          deps.hintEl.textContent = 'Adding this piece here would touch another spot. Try a different piece.';
        }
        return;
      }

      // Pure blocked flip within placing (triggered by PLACEMENT_BLOCKED/OK
      // dispatched after showGhost — which already ran above).
      if (
        next.kind === 'placing' && prev.kind === 'placing' &&
        !hasPlacingIdentityChanged(prev, next) &&
        prev.blocked !== next.blocked
      ) {
        deps.picker.setCommittable(!next.blocked);
        return;
      }

      // Drag-yaw within placing (GHOST_ROTATED): apply the delta to the
      // ghost mesh so the visual preview tracks the accumulated state yaw.
      if (
        next.kind === 'placing' && prev.kind === 'placing' &&
        !hasPlacingIdentityChanged(prev, next) &&
        prev.yawRad !== next.yawRad
      ) {
        deps.placement.rotateGhost(next.yawRad - prev.yawRad);
        return;
      }

      // Leaving placing for idle (cancel).
      if (prev.kind === 'placing' && next.kind === 'idle' && action.type === 'CANCEL_CLICKED') {
        deps.placement.reset();
        deps.picker.setCommittable(false);
        deps.hintEl.textContent = `Cancelled. ${deps.verb} a glowing dot to try again.`;
        return;
      }

      // Grow: placing → submitting. Fire the POST and wire its resolution.
      if (prev.kind === 'placing' && next.kind === 'submitting') {
        deps.picker.setSubmitting(true);
        const stillWaiting = startWaiting('submitting');
        submitTreePolyp(
          {
            variant: next.picker.variant,
            seed: next.seed,
            colorKey: next.picker.colorKey,
            parentId: next.parentId,
            attachIndex: next.attachIndex,
            attachYaw: next.yawRad,
          },
        ).then(
          (polyp) => {
            deps.add(polyp);
            if (stillWaiting()) deps.dispatch({ type: 'COMMIT_RESOLVED', polypId: polyp.id });
          },
          (err: unknown) => {
            if (!stillWaiting()) return;
            const msg = err instanceof Error ? err.message : String(err);
            deps.hintEl.textContent = `Grow failed: ${msg}`;
            deps.dispatch({ type: 'COMMIT_REJECTED', error: msg });
          },
        );
        return;
      }

      // Commit resolved: submitting → idle via COMMIT_RESOLVED.
      // (submitting → idle can also happen via TREE_RESET_EXTERNAL; that case
      // is handled by the external-reset branch below.)
      if (
        prev.kind === 'submitting' && next.kind === 'idle' &&
        action.type === 'COMMIT_RESOLVED'
      ) {
        deps.placement.reset();
        deps.picker.setCommittable(false);
        deps.hintEl.textContent = `Grown! ${deps.verb} another dot to plant again.`;
        return;
      }

      // Undo clicked: idle → undoing. Fire DELETE and wire resolution.
      if (prev.kind === 'idle' && next.kind === 'undoing') {
        deps.hintEl.textContent = 'Undoing…';
        const stillWaiting = startWaiting('undoing');
        deleteTreePolyp(next.polypId).then(
          () => {
            deps.remove(next.polypId);
            if (stillWaiting()) deps.dispatch({ type: 'UNDO_RESOLVED' });
          },
          (err: unknown) => {
            if (!stillWaiting()) return;
            const msg = err instanceof Error ? err.message : String(err);
            deps.hintEl.textContent = `Undo failed: ${msg}`;
            deps.dispatch({ type: 'UNDO_REJECTED', error: msg });
          },
        );
        return;
      }

      // Undo resolved: undoing → idle. Show success hint.
      if (prev.kind === 'undoing' && next.kind === 'idle' && action.type === 'UNDO_RESOLVED') {
        deps.hintEl.textContent = `Undone. ${deps.verb} a glowing dot to plant again.`;
        return;
      }

      // Undo rejected: undoing → idle. Error hint already set by reject callback.
      if (prev.kind === 'undoing' && next.kind === 'idle' && action.type === 'UNDO_REJECTED') {
        return;
      }

      // Clear: any → resetting. Wipe the ghost immediately, fire the API.
      if (prev.kind !== 'resetting' && next.kind === 'resetting') {
        deps.placement.reset();
        deps.picker.setCommittable(false);
        deps.hintEl.textContent = 'Clearing…';
        const stillWaiting = startWaiting('resetting');
        resetTree().then(
          ({ polyps }) => {
            deps.reset(polyps);
            if (stillWaiting()) deps.dispatch({ type: 'RESET_RESOLVED' });
          },
          (err: unknown) => {
            if (!stillWaiting()) return;
            const msg = err instanceof Error ? err.message : String(err);
            deps.hintEl.textContent = `Clear failed: ${msg}`;
            deps.dispatch({ type: 'RESET_REJECTED', error: msg });
          },
        );
        return;
      }

      // Resetting → idle via RESET_RESOLVED. Success hint.
      if (
        prev.kind === 'resetting' && next.kind === 'idle' &&
        action.type === 'RESET_RESOLVED'
      ) {
        deps.hintEl.textContent = `Cleared. ${deps.verb} a glowing dot to start growing.`;
        return;
      }

      // Resetting → idle via RESET_REJECTED. Error hint was already written
      // by the reject callback above; no further work.
      if (
        prev.kind === 'resetting' && next.kind === 'idle' &&
        action.type === 'RESET_REJECTED'
      ) {
        return;
      }

      // TREE_RESET_EXTERNAL: any → idle. The session has already cleared the
      // tree; here we just drop any pending ghost and unwind submit UI.
      //
      // Cases depending on `prev.kind`:
      //   - placing/submitting/undoing: a remote user reset while we were interacting.
      //   - resetting: our own local clear — the server's tree_reset echo
      //     arrived before our HTTP resolve. Success hint.
      //   - idle: nothing to do (no ghost, no UI to unwind).
      if (next.kind === 'idle' && action.type === 'TREE_RESET_EXTERNAL') {
        if (prev.kind === 'placing') {
          deps.placement.reset();
          deps.picker.setCommittable(false);
          deps.hintEl.textContent = 'Tree was reset by another user.';
        } else if (prev.kind === 'submitting') {
          deps.placement.reset();
          deps.picker.setCommittable(false);
          deps.hintEl.textContent = 'Tree was reset by another user.';
        } else if (prev.kind === 'undoing') {
          deps.hintEl.textContent = 'Tree was reset by another user.';
        } else if (prev.kind === 'resetting') {
          deps.hintEl.textContent = `Cleared. ${deps.verb} a glowing dot to start growing.`;
        }
        // prev === 'idle': no-op.
        return;
      }
    },
  };
}

/** True when the placing-state identity fields (slot + variant + seed + color)
 *  changed between prev and next. Used to decide whether to re-show the ghost
 *  vs. only updating the commit button for a pure blocked flip. */
function hasPlacingIdentityChanged(
  prev: TreeState & { kind: 'placing' },
  next: TreeState & { kind: 'placing' },
): boolean {
  return (
    prev.parentId !== next.parentId ||
    prev.attachIndex !== next.attachIndex ||
    prev.seed !== next.seed ||
    prev.picker.variant !== next.picker.variant ||
    prev.picker.colorKey !== next.picker.colorKey
  );
}
