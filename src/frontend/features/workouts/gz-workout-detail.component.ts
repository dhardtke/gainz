import type { RawHtml } from '../../ui/html.ts';
import { define } from '../../ui/base.ts';
import { html } from '../../ui/html.ts';
import { formatDate, formatVolume, plural, relativeDay } from '../../ui/format.ts';
import { navigate } from '../../app/router.ts';
import type { ExerciseWithStatsDto } from '../../../shared/dto/exercise.ts';
import type { LiftSetDto } from '../../../shared/dto/set.ts';
import type { EditWorkoutDto, WorkoutDto, WorkoutExerciseDto, WorkoutWithExercisesDto } from '../../../shared/dto/workout.ts';
import type { ExerciseId } from '../../../shared/flavors.ts';
import { type GzAddSetFormComponent, LastSessionCache } from './internal/gz-add-set-form.component.ts';
import { type GzSetRowComponent, SET_UPDATED_EVENT } from './internal/gz-set-row.component.ts';
import { repeatWorkout } from './internal/repeat-workout.ts';
import { swapExercise } from './internal/swap-exercise.ts';
import { toast, toastError } from '../../ui/toast.ts';
import { confirmAction } from '../../ui/confirm/confirm.ts';
import { GzView } from '../../ui/view.ts';
import { keepRowFocus } from '../../ui/editable-row.ts';
import { exerciseFacade } from '../exercises/exercises.facade.ts';
import { workoutFacade } from './workouts.facade.ts';
import '../exercises/gz-muscle-group-icon.component.ts';

function isSetLogged(detail: unknown): detail is { exerciseId: number } {
  return typeof detail === 'object' && detail !== null && 'exerciseId' in detail && typeof detail.exerciseId === 'number';
}

// Only gz-set-row emits it, with the set the API returned.
function isLiftSet(detail: unknown): detail is LiftSetDto {
  return typeof detail === 'object' && detail !== null && 'id' in detail && typeof detail.id === 'number';
}

// Only a weighted exercise's weight is load, as on the dashboard.
function volumeOf(group: WorkoutExerciseDto): number {
  return group.kind === 'weighted' ? group.sets.reduce((total, set) => total + set.reps * set.weight, 0) : 0;
}

function workoutName(workout: WorkoutWithExercisesDto): string {
  return workout.title ?? formatDate(workout.performedOn);
}

interface WorkoutDetailData {
  workout: WorkoutWithExercisesDto;
  exercises: ExerciseWithStatsDto[];
}

export class GzWorkoutDetailComponent extends GzView<WorkoutDetailData> {
  override loadingText = 'Loading workout…';

  // Unsaved details; every logged set re-renders the form, so the DOM can't hold them.
  #edits: Record<string, string> | null = null;

  // Serialized so Enter and the change it commits save once.
  #saving: Promise<void> = Promise.resolve();

  // `null` for all collapsed, `undefined` until the first load has decided.
  #openExerciseId: ExerciseId | null | undefined = undefined;

  #detailsOpen = false;

  // The bar value last shown, so a re-rendered bar can slide from it.
  #barValue: number | null = null;

  // Loaded once: nothing on this page creates or edits an exercise.
  #exercises: Promise<ExerciseWithStatsDto[]> | null = null;

  // Here, not in the form: every render of this page creates a new form.
  readonly #lastSessions = new LastSessionCache();

  // Carried from the form a render replaces to the one it creates.
  #addSetDraft: Record<string, string> | null = null;

  override connectedCallback(): void {
    super.connectedCallback();
    this.root.addEventListener('sets-changed', () => {
      void this.#keepingFocus(() => this.reload());
    });
    this.root.addEventListener(SET_UPDATED_EVENT, (event) => {
      if (event instanceof CustomEvent && isLiftSet(event.detail)) {
        const updated = event.detail;
        this.#patchWorkout((workout) => ({
          ...workout,
          exercises: workout.exercises.map((group) => ({ ...group, sets: group.sets.map((set) => (set.id === updated.id ? updated : set)) })),
        }));
      }
    });
    this.root.addEventListener('set-logged', (event) => {
      if (event instanceof CustomEvent && isSetLogged(event.detail)) {
        this.#openExerciseId = event.detail.exerciseId;
      }
      void this.reload().then(() => this.$<GzAddSetFormComponent>('gz-add-set-form')?.focusReps());
    });
  }

  async #keepingFocus(rerender: () => Promise<void> | void): Promise<void> {
    const active = this.root.activeElement;
    const restoreRow = keepRowFocus(this.root, 'id');
    const detailsField = active instanceof HTMLElement && active.closest('form.details') ? active.id : '';
    await rerender();
    if (!restoreRow() && detailsField) {
      this.$<HTMLElement>(`#${detailsField}`)?.focus();
    }
  }

  #showWorkout(change: (workout: WorkoutWithExercisesDto) => WorkoutWithExercisesDto): void {
    if (this.data) {
      this.show({ ...this.data, workout: change(this.data.workout) });
    }
  }

  // For a change that adds, removes or locks nothing: re-rendering would replace the field the save's blur
  // moved to, and a phone would close its keyboard.
  #patchWorkout(change: (workout: WorkoutWithExercisesDto) => WorkoutWithExercisesDto): void {
    if (!this.data) {
      return;
    }
    const workout = change(this.data.workout);
    this.replaceData({ ...this.data, workout });
    const sets = workout.exercises.flatMap((group) => group.sets);
    const doneCount = sets.filter((set) => set.done).length;

    this.#replace('hgroup', this.#headerTemplate(workout));
    this.#replace('.summary', this.#summaryTemplate(workout));
    this.#replace('.progress-strip', this.#progressStrip(doneCount, sets.length));
    this.#slideBar();
    for (const group of workout.exercises) {
      const summary = this.$(`details[data-exercise-id='${group.exerciseId}'] > summary`);
      if (summary) {
        const menu = summary.querySelector('.group-menu');
        summary.innerHTML = String(this.#groupHeadTemplate(group));
        if (menu) {
          summary.append(menu);
        }
      }
    }
    for (const row of this.$$<GzSetRowComponent>('gz-set-row')) {
      row.set = sets.find((candidate) => candidate.id === Number(row.dataset.id));
    }
    this.$<GzAddSetFormComponent>('gz-add-set-form')?.updateSets(this.#loggedOrder(sets));
  }

  #replace(selector: string, markup: RawHtml): void {
    const element = this.$(selector);
    if (element) {
      element.outerHTML = String(markup);
    }
  }

  override render(): void {
    this.#addSetDraft = this.$<GzAddSetFormComponent>('gz-add-set-form')?.draft ?? null;
    super.render();
  }

  // Logged order: the add-set form starts from the last set it is given.
  #loggedOrder(sets: LiftSetDto[]): LiftSetDto[] {
    return sets.toSorted((a, b) => a.position - b.position || a.id - b.id);
  }

  override async load(): Promise<WorkoutDetailData> {
    this.#exercises ??= exerciseFacade.list().then(
      (page) => page.items,
      (error: unknown) => {
        // Not cached, so the next load asks again.
        this.#exercises = null;
        throw error;
      },
    );
    const [workout, exercises] = await Promise.all([workoutFacade.get(this.numericAttribute('workout-id')), this.#exercises]);
    return { workout, exercises };
  }

  override async handleAction(action: string, element: HTMLElement): Promise<void> {
    const menu = element.closest<HTMLElement>('[popover]');
    if (menu?.matches(':popover-open') === true) {
      menu.hidePopover();
    }

    if (action === 'move-exercise-up' || action === 'move-exercise-down') {
      const exerciseId = Number(element.dataset.exerciseId);
      const direction = action === 'move-exercise-up' ? 'up' : 'down';
      let moved: WorkoutWithExercisesDto;
      try {
        moved = await workoutFacade.moveExercise(this.numericAttribute('workout-id'), exerciseId, direction);
      } catch (error) {
        toastError(error);
        return;
      }
      this.#showWorkout(() => moved);
      this.$<HTMLButtonElement>(`[popovertarget='exercise-menu-${exerciseId}']`)?.focus();
      return;
    }

    if (action === 'swap-exercise') {
      await this.#swap(Number(element.dataset.exerciseId));
      return;
    }

    if (action === 'finish-workout') {
      const items = this.data ? this.#incompleteItems(this.data.workout.exercises) : [];
      if (
        items.length > 0 &&
        !(await confirmAction({ title: `Finish with ${plural(items.length, 'exercise')} incomplete?`, items, confirmLabel: 'Mark workout done' }))
      ) {
        return;
      }
      if (await this.#update({ done: true })) {
        toast('Workout done', 'success');
      }
      return;
    }

    if (action === 'reopen-workout') {
      await this.#update({ done: false });
      return;
    }

    if (action === 'repeat-workout') {
      if (this.data) {
        await repeatWorkout(this.data.workout);
      }
      return;
    }

    if (action !== 'delete-workout') {
      return;
    }
    if (
      !(await confirmAction({
        title: 'Delete workout?',
        message: 'All of its sets are deleted too. This cannot be undone.',
        confirmLabel: 'Delete',
        danger: true,
      }))
    ) {
      return;
    }
    try {
      await workoutFacade.delete(this.numericAttribute('workout-id'));
      toast('Workout deleted', 'success');
      navigate('/workouts');
    } catch (error) {
      toastError(error);
    }
  }

  async #swap(exerciseId: ExerciseId): Promise<void> {
    const group = this.data?.workout.exercises.find((candidate) => candidate.exerciseId === exerciseId);
    if (!this.data || !group) {
      return;
    }
    const before = this.data.workout.exercises.map((candidate) => candidate.exerciseId);
    const swapped = await swapExercise(this.data.workout.id, group, before, this.data.exercises);
    if (!swapped) {
      return;
    }
    this.#openExerciseId = swapped.exercises.find((candidate) => !before.includes(candidate.exerciseId))?.exerciseId ?? null;
    this.#showWorkout(() => swapped);
  }

  // The response carries no `exercises`, so the loaded ones are kept.
  async #update(changes: EditWorkoutDto): Promise<boolean> {
    let updated: WorkoutDto;
    try {
      updated = await workoutFacade.update(this.numericAttribute('workout-id'), changes);
    } catch (error) {
      toastError(error);
      return false;
    }
    if (changes.done === undefined) {
      this.#patchWorkout((workout) => ({ ...workout, ...updated }));
    } else {
      await this.#keepingFocus(() => {
        this.#showWorkout((workout) => ({ ...workout, ...updated }));
      });
    }
    return true;
  }

  #incompleteItems(exercises: WorkoutExerciseDto[]): string[] {
    return exercises
      .filter((group) => group.sets.some((set) => !set.done))
      .map((group) => `${group.exerciseName} — ${group.sets.filter((set) => set.done).length}/${group.sets.length} sets`);
  }

  async #saveDetails(form: HTMLFormElement): Promise<void> {
    const workout = this.data?.workout;
    if (!workout || !form.reportValidity()) {
      return;
    }
    const { performedOn = '', title = '', notes = '' } = this.formData(form);
    const changes: EditWorkoutDto = {};
    if (performedOn !== workout.performedOn) {
      changes.performedOn = performedOn;
    }
    if (title !== (workout.title ?? '')) {
      changes.title = title;
    }
    if (notes !== (workout.notes ?? '')) {
      changes.notes = notes;
    }
    if (Object.keys(changes).length > 0) {
      await this.#update(changes);
    }
  }

  override afterRender(): void {
    if (!this.data) {
      return;
    }
    const { workout, exercises } = this.data;
    const sets = workout.exercises.flatMap((group) => group.sets);

    for (const row of this.$$<GzSetRowComponent>('gz-set-row')) {
      const id = Number(row.dataset.id);
      row.index = Number(row.dataset.index);
      row.locked = workout.done;
      row.kind = workout.exercises.find((group) => group.sets.some((candidate) => candidate.id === id))?.kind ?? 'weighted';
      row.set = sets.find((candidate) => candidate.id === id);
    }

    for (const group of this.$$<HTMLDetailsElement>("details[name='exercises']")) {
      const id = Number(group.dataset.exerciseId);
      // `toggle` does not bubble; the closing group's toggle fires second, so the id survives.
      group.addEventListener('toggle', () => {
        if (group.open) {
          this.#openExerciseId = id;
        } else if (this.#openExerciseId === id) {
          this.#openExerciseId = null;
        }
      });
    }

    // A click in a group's menu would toggle the group. Spared: a link, which gz-app no longer routes once
    // default-prevented, and the trigger, which would no longer open the menu.
    for (const menu of this.$$('.group-menu')) {
      menu.addEventListener('click', (event) => {
        if (
          !event.composedPath().some((target) => target instanceof HTMLAnchorElement || (target instanceof HTMLElement && target.hasAttribute('popovertarget')))
        ) {
          event.preventDefault();
        }
      });
    }

    const section = this.$<HTMLDetailsElement>('details.details-section');
    section?.addEventListener('toggle', () => {
      this.#detailsOpen = section.open;
    });

    const details = this.$<HTMLFormElement>('form.details');
    details?.addEventListener('input', () => {
      this.#edits = this.formData(details);
    });
    const save = (form: HTMLFormElement): void => {
      this.#saving = this.#saving.then(() => this.#saveDetails(form));
    };
    details?.addEventListener('change', () => {
      save(details);
    });
    // A multi-field form without a submit button ignores Enter.
    details?.addEventListener('keydown', (event) => {
      if (event.key === 'Enter' && event.target instanceof HTMLInputElement) {
        event.preventDefault();
        save(details);
      }
    });

    const addSet = this.$<GzAddSetFormComponent>('gz-add-set-form');
    if (addSet) {
      addSet.workoutId = workout.id;
      addSet.exercises = exercises;
      addSet.lastSessions = this.#lastSessions;
      addSet.draft = this.#addSetDraft;
      addSet.sets = this.#loggedOrder(sets);
    }

    this.#slideBar();
  }

  #slideBar(): void {
    const bar = this.$<HTMLProgressElement>('progress');
    if (bar) {
      const target = Number(bar.dataset.value);
      if (bar.value !== target) {
        // A fresh element: lay out the old width first, so the transition has a start.
        bar.getBoundingClientRect();
        bar.value = target;
      }
    }
    this.#barValue = bar ? Number(bar.dataset.value) : null;
  }

  #openFor(exercises: WorkoutExerciseDto[]): ExerciseId | null {
    if (this.#openExerciseId === undefined) {
      const next = exercises.find((group) => group.sets.some((set) => !set.done)) ?? exercises.at(-1);
      this.#openExerciseId = next?.exerciseId ?? null;
    } else if (this.#openExerciseId !== null && !exercises.some((group) => group.exerciseId === this.#openExerciseId)) {
      this.#openExerciseId = null;
    }
    return this.#openExerciseId;
  }

  override titleFor({ workout }: WorkoutDetailData): string {
    return workoutName(workout);
  }

  #headerTemplate(workout: WorkoutWithExercisesDto): RawHtml {
    return html`
      <hgroup>
        <h1 data-testid="heading">${workoutName(workout)}</h1>
        <p class="text-light" data-testid="subtitle">${formatDate(workout.performedOn)} · ${relativeDay(workout.performedOn)}</p>
      </hgroup>
    `;
  }

  // No `name`, so it stays out of the exercises' exclusive accordion group.
  #detailsTemplate(workout: WorkoutWithExercisesDto): RawHtml {
    const edits = this.#edits ?? {
      performedOn: workout.performedOn,
      title: workout.title ?? '',
      notes: workout.notes ?? '',
    };

    return html`
      <details class="details-section" data-testid="details-section" ${this.#detailsOpen ? 'open' : ''}>
        <summary data-testid="details-summary">Details & notes</summary>
        <div class="vstack gap-2">
          <form class="details vstack gap-2" data-testid="details-form">
            <div class="fields">
              <div class="field">
                <label for="performedOn">Date</label>
                <input id="performedOn" name="performedOn" type="date" value="${edits.performedOn}" required data-testid="performedOn" />
              </div>
              <div class="field grow">
                <label for="title">Title</label>
                <input id="title" name="title" type="text" maxlength="120" value="${edits.title}" data-testid="title" />
              </div>
            </div>
            <div class="field">
              <label for="notes">Session notes</label>
              <textarea id="notes" name="notes" maxlength="2000" placeholder="How did it feel?" data-testid="notes">${edits.notes}</textarea>
            </div>
          </form>
          <div><button data-variant="danger" data-action="delete-workout" data-testid="delete-workout">Delete workout</button></div>
        </div>
      </details>
    `;
  }

  #progressStrip(doneCount: number, setCount: number): RawHtml {
    if (setCount === 0) {
      return html``;
    }
    const complete = doneCount === setCount;
    return html`
      <div class="progress-strip ${complete ? 'complete' : ''}" data-testid="progress-strip">
        <span class="label" data-testid="progress-label">${complete ? '✓ ' : ''}${doneCount}/${setCount} sets</span>
        <progress
          value="${this.#barValue ?? doneCount}"
          data-value="${doneCount}"
          max="${setCount}"
          aria-label="${doneCount} of ${setCount} sets done"
          data-testid="progress-bar"
        ></progress>
        <span class="percent text-light" data-testid="progress-percent">${Math.floor((doneCount * 100) / setCount)}%</span>
      </div>
    `;
  }

  #finishTemplate(workout: WorkoutWithExercisesDto, setCount: number): RawHtml {
    if (setCount === 0) {
      return html``;
    }
    if (workout.done) {
      return html`
        <div class="hstack gap-2">
          <button class="outline" data-action="reopen-workout" data-testid="reopen-workout">Reopen workout</button>
          <button class="outline" data-action="repeat-workout" data-testid="repeat-workout" title="Copy these sets into a new session dated today">
            Repeat
          </button>
        </div>
      `;
    }
    return html`<div><button data-action="finish-workout" data-testid="finish-workout">Mark workout done</button></div>`;
  }

  #progressBadge(doneCount: number, setCount: number): RawHtml {
    if (setCount === 0) {
      return html``;
    }
    if (doneCount === setCount) {
      return html`<span class="badge" data-variant="success" data-testid="progress">✓ Done</span>`;
    }
    return html`<span class="badge outline" data-testid="progress">${doneCount}/${setCount} done</span>`;
  }

  #groupSummary(group: WorkoutExerciseDto): string {
    const count = group.sets.length;
    if (group.kind !== 'weighted') {
      const reps = group.sets.reduce((total, set) => total + set.reps, 0);
      return `${plural(count, 'set')} · ${plural(reps, 'rep')}`;
    }
    return `${plural(count, 'set')} · ${formatVolume(volumeOf(group))}`;
  }

  #groupHeadTemplate(group: WorkoutExerciseDto): RawHtml {
    const doneCount = group.sets.filter((set) => set.done).length;
    return html`
      <gz-muscle-group-icon group="${group.muscleGroup ?? ''}" label="${group.muscleGroup ?? ''}"></gz-muscle-group-icon>
      <span class="exercise-name" data-testid="exercise-name">${group.exerciseName}</span>
      <span class="group-stats text-light" data-testid="group-stats">${this.#groupSummary(group)}</span>
      ${this.#progressBadge(doneCount, group.sets.length)}
    `;
  }

  #groupTemplate(group: WorkoutExerciseDto, open: ExerciseId | null, first: boolean, last: boolean, done: boolean): RawHtml {
    const { exerciseId: id, exerciseName: name } = group;
    return html`
      <details name="exercises" data-exercise-id="${id}" data-testid="exercise-group" ${id === open ? 'open' : ''}>
        <summary>
          ${this.#groupHeadTemplate(group)}
          <ot-dropdown class="group-menu">
            <button type="button" class="outline small" popovertarget="exercise-menu-${id}" aria-label="Actions for ${name}" data-testid="group-menu">
              <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
                <circle cx="5" cy="12" r="2" />
                <circle cx="12" cy="12" r="2" />
                <circle cx="19" cy="12" r="2" />
              </svg>
            </button>
            <menu popover id="exercise-menu-${id}">
              ${
                first
                  ? ''
                  : html`<button role="menuitem" class="ghost" data-action="move-exercise-up" data-exercise-id="${id}" data-testid="move-up">Move up</button>`
              }
              ${
                last
                  ? ''
                  : html`<button role="menuitem" class="ghost" data-action="move-exercise-down" data-exercise-id="${id}" data-testid="move-down">
                      Move down
                    </button>`
              }
              ${
                done
                  ? ''
                  : html`<button role="menuitem" class="ghost" data-action="swap-exercise" data-exercise-id="${id}" data-testid="swap-exercise">
                      Swap exercise
                    </button>`
              }
              <a role="menuitem" class="button ghost" href="/exercises/${id}" data-testid="history-link">History</a>
            </menu>
          </ot-dropdown>
        </summary>
        <div class="sets">
          ${group.sets.map((set, index) => html`<gz-set-row data-id="${set.id}" data-index="${index + 1}" data-testid="set-row"></gz-set-row>`)}
        </div>
      </details>
    `;
  }

  #summaryTemplate(workout: WorkoutWithExercisesDto): RawHtml {
    const sets = workout.exercises.flatMap((group) => group.sets);
    const volume = workout.exercises.reduce((total, group) => total + volumeOf(group), 0);
    const reps = sets.reduce((total, set) => total + set.reps, 0);
    const exercises = new Set(sets.map((set) => set.exerciseId)).size;
    return html`
      <div class="summary hstack gap-2" data-testid="summary">
        <span class="text-light" data-testid="totals">
          ${plural(sets.length, 'set')} · ${plural(exercises, 'exercise')} · ${plural(reps, 'rep')} · ${formatVolume(volume)}
        </span>
        ${workout.done ? html`<span class="badge" data-variant="success" data-testid="workout-done">✓ Done</span>` : ''}
      </div>
    `;
  }

  override readyTemplate({ workout }: WorkoutDetailData): RawHtml {
    const sets = workout.exercises.flatMap((group) => group.sets);
    const doneCount = sets.filter((set) => set.done).length;
    const open = this.#openFor(workout.exercises);

    return html`
      <div class="vstack">
        ${this.#progressStrip(doneCount, sets.length)} ${this.#headerTemplate(workout)} ${this.#summaryTemplate(workout)}

        <section class="vstack gap-2">
          <h2>Sets</h2>
          ${
            sets.length === 0
              ? html`<p class="empty" data-testid="empty">No sets logged for this session yet.</p>`
              : html`<div class="exercises">
                  ${workout.exercises.map((group, index, all) => this.#groupTemplate(group, open, index === 0, index === all.length - 1, workout.done))}
                </div>`
          }
        </section>

        ${workout.done ? '' : html`<gz-add-set-form data-testid="add-set-form"></gz-add-set-form>`} ${this.#finishTemplate(workout, sets.length)}
        ${this.#detailsTemplate(workout)}
      </div>
    `;
  }
}

await define('gz-workout-detail', GzWorkoutDetailComponent, import.meta.url);
