// Type declaration for the unmodified upstream engine/application-answers.mjs helper.
declare module "../../../*/application-answers.mjs" {
  export interface ApplicationAnswerSelection {
    question: string;
    selection?: string;
    answer?: string;
  }

  export interface ApplicationAnswerFreeText {
    question: string;
    answer: string;
  }

  export interface ApplicationAnswerFieldValue {
    question?: string;
    field?: string;
    answer?: string;
    value?: string;
  }

  export interface ApplicationAnswersSnapshot {
    date: string;
    state: string;
    freeText: ApplicationAnswerFreeText[];
    selections: ApplicationAnswerSelection[];
    fieldValues: ApplicationAnswerFieldValue[];
    files: unknown[];
  }

  export function parseApplicationAnswersSection(
    reportText: string,
    options?: { strict?: boolean },
  ): ApplicationAnswersSnapshot | null;
}
