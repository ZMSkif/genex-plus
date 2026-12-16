/** The Questions page's words. */
import { t } from "../../../shared/i18n.ts";
import { type Question, QuestionAsker } from "../../../shared/questions.ts";

export const QUESTION_WORDS = {
  title: t("Questions"),
  waiting: t("Waiting for you"),
  closed: t("Answered"),
  emptyTitle: t("No questions"),
  emptySubtitle: t("When an agent needs your decision, its question waits here."),
  loadFailed: t("Could not load the questions."),
  several: t("Choose one or more"),
  own: t("Your own answer"),
  ownHint: t("Write your own answer or add to your choice"),
  marks: t("Marked areas"),
  send: t("Send answer"),
  sending: t("Sending…"),
  decide: t("Decide for me"),
  openChat: t("Open chat"),
  open: (label: string) => t("Open full screen: {label}", { label }),
  compare: t("Compare"),
  single: t("One at a time"),
  mark: t("Mark an area"),
  fullScreen: t("Full screen"),
  leaveFullScreen: t("Leave full screen"),
  previous: t("Previous (←)"),
  next: t("Next (→)"),
  comment: t("What about this area?"),
  add: t("Add"),
  cancel: t("Cancel"),
  remove: (text: string) => t("Remove: {text}", { text }),
  yourAnswer: t("Your answer"),
  decided: t("You left it to the agent."),
  withdrawn: t("The agent no longer needs an answer."),
  noLongerWaits: t("This question no longer waits for an answer."),
  undelivered: t("Your answer is saved. The agent gets it with its next turn."),
} as const;

/** What waits: "Waits for your answer: Main menu". */
export const holdsWords = (task: string): string => t("Waits for your answer: {task}", { task });

/** Who asked: the worker by its title, or the chat's own agent. */
export function askerWords(question: Pick<Question, "asker" | "worker">): string {
  if (question.asker === QuestionAsker.Worker && question.worker) return question.worker;
  return t("Main agent");
}
