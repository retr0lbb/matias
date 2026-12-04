import {
  allAssessmentFixtures,
  openEndedWithoutLinesAssessment,
  shortAssessment,
} from '../__fixtures__/assessments.js';
import { DEFAULT_OPEN_ENDED_LINES, MAX_OPEN_ENDED_LINES } from '../blocks/open-ended.block.js';
import { getDocumentType } from '../types/registry.js';

const {
  aiContent: aiAssessmentSchema,
  aiDraft: aiDraftSchema,
  content: assessmentContentSchema,
} = getDocumentType('assessment').schemas.content;

const buildMultipleChoice = (overrides: Record<string, unknown> = {}) => ({
  kind: 'multiple_choice',
  statement: 'Statement',
  points: 1,
  alternatives: ['A', 'B', 'C'],
  correctIndex: 0,
  ...overrides,
});

const buildOpenEnded = (overrides: Record<string, unknown> = {}) => ({
  kind: 'open_ended',
  statement: 'Statement',
  points: 1,
  expectedAnswer: 'Answer',
  ...overrides,
});

const buildAi = (question: Record<string, unknown>) => ({
  title: 'Title',
  sections: [{ title: 'Section', blocks: [question] }],
});

const buildContent = (sections: Array<{ id: string; questionIds: string[] }>) => ({
  title: 'Title',
  sections: sections.map((section) => ({
    id: section.id,
    title: 'Section',
    blocks: section.questionIds.map((id) => ({ id, ...buildOpenEnded() })),
  })),
});

describe('aiAssessmentSchema', () => {
  it.each(Object.entries(allAssessmentFixtures))(
    'should accept the %s fixture',
    (_name, fixture) => {
      const result = aiAssessmentSchema.safeParse(fixture);

      expect(result.success).toBe(true);
    },
  );

  it.each([
    ['the title is empty', { ...shortAssessment, title: '' }],
    [
      'a section has no questions',
      { title: 'Title', sections: [{ title: 'Section', blocks: [] }] },
    ],
    [
      'a section title is empty',
      { title: 'Title', sections: [{ title: '', blocks: [buildOpenEnded()] }] },
    ],
    ['the question kind is unknown', buildAi(buildOpenEnded({ kind: 'true_false' }))],
    ['points is 0', buildAi(buildOpenEnded({ points: 0 }))],
    ['points is negative', buildAi(buildOpenEnded({ points: -1 }))],
  ])('should reject the content when %s', (_name, content) => {
    const result = aiAssessmentSchema.safeParse(content);

    expect(result.success).toBe(false);
  });

  describe('clarification', () => {
    it('should report an issue on sections when there are no sections and no clarification', () => {
      const result = aiAssessmentSchema.safeParse({
        ...shortAssessment,
        sections: [],
      });

      expect(result.success).toBe(false);
      expect(result.error?.issues).toEqual([
        expect.objectContaining({ code: 'custom', path: ['sections'] }),
      ]);
    });

    it.each([1, 500])(
      'should accept a %s-character clarification instead of sections',
      (length) => {
        const result = aiAssessmentSchema.safeParse({
          title: 'Title',
          sections: [],
          clarification: 'a'.repeat(length),
        });

        expect(result.success).toBe(true);
      },
    );

    it.each([0, 501])('should reject a %s-character clarification', (length) => {
      const result = aiAssessmentSchema.safeParse({
        ...shortAssessment,
        clarification: 'a'.repeat(length),
      });

      expect(result.success).toBe(false);
    });
  });

  describe('multiple_choice', () => {
    it.each([
      ['one alternative', { alternatives: ['A'] }],
      ['six alternatives', { alternatives: ['A', 'B', 'C', 'D', 'E', 'F'] }],
      ['an empty alternative', { alternatives: ['A', ''] }],
      ['a negative correctIndex', { correctIndex: -1 }],
      ['a fractional correctIndex', { correctIndex: 1.5 }],
    ])('should reject the question when it has %s', (_name, overrides) => {
      const result = aiAssessmentSchema.safeParse(buildAi(buildMultipleChoice(overrides)));

      expect(result.success).toBe(false);
    });

    it('should accept correctIndex when it points to the last alternative', () => {
      const result = aiAssessmentSchema.safeParse(
        buildAi(buildMultipleChoice({ correctIndex: 2 })),
      );

      expect(result.success).toBe(true);
    });

    it('should report a custom issue on correctIndex when it is past the last alternative', () => {
      const result = aiAssessmentSchema.safeParse(
        buildAi(buildMultipleChoice({ correctIndex: 3 })),
      );

      expect(result.success).toBe(false);
      expect(result.error?.issues).toEqual([
        expect.objectContaining({
          code: 'custom',
          path: ['sections', 0, 'blocks', 0, 'correctIndex'],
        }),
      ]);
    });
  });

  describe('open_ended', () => {
    it('should default lines when the AI omits it', () => {
      const result = aiAssessmentSchema.parse(openEndedWithoutLinesAssessment);

      expect(result.sections[0].blocks[0]).toMatchObject({
        kind: 'open_ended',
        lines: DEFAULT_OPEN_ENDED_LINES,
      });
    });

    it.each([0, MAX_OPEN_ENDED_LINES])('should keep lines when it is %s', (lines) => {
      const result = aiAssessmentSchema.parse(buildAi(buildOpenEnded({ lines })));

      expect(result.sections[0].blocks[0]).toMatchObject({ lines });
    });

    it.each([-1, MAX_OPEN_ENDED_LINES + 1, 2.5])(
      'should reject the question when lines is %s',
      (lines) => {
        const result = aiAssessmentSchema.safeParse(buildAi(buildOpenEnded({ lines })));

        expect(result.success).toBe(false);
      },
    );
  });
});

describe('aiDraftSchema', () => {
  it('should keep the header text the teacher gave when it is valid', () => {
    const header = { institutionName: 'Escola', subject: 'Biologia' };

    const result = aiDraftSchema.parse({ ...shortAssessment, header });

    expect(result.header).toEqual(header);
  });

  it('should reject the draft when a header text is empty', () => {
    const result = aiDraftSchema.safeParse({
      ...shortAssessment,
      header: { institutionName: '' },
    });

    expect(result.success).toBe(false);
  });
});

describe('assessmentContentSchema', () => {
  it('should accept content when every section and question has a unique id', () => {
    const result = assessmentContentSchema.safeParse(
      buildContent([
        { id: 'sec_1', questionIds: ['q_1', 'q_2'] },
        { id: 'sec_2', questionIds: ['q_3'] },
      ]),
    );

    expect(result.success).toBe(true);
  });

  it.each([
    ['there are no sections', { title: 'Title', sections: [] }],
    [
      'a section id is missing',
      {
        title: 'Title',
        sections: [{ title: 'Section', blocks: [{ id: 'q_1', ...buildOpenEnded() }] }],
      },
    ],
    [
      'a section id is empty',
      {
        title: 'Title',
        sections: [
          {
            id: '',
            title: 'Section',
            blocks: [{ id: 'q_1', ...buildOpenEnded() }],
          },
        ],
      },
    ],
    [
      'a section has no questions',
      {
        title: 'Title',
        sections: [{ id: 'sec_1', title: 'Section', blocks: [] }],
      },
    ],
    [
      'a question id is missing',
      {
        title: 'Title',
        sections: [{ id: 'sec_1', title: 'Section', blocks: [buildOpenEnded()] }],
      },
    ],
    ['a question id is empty', buildContent([{ id: 'sec_1', questionIds: [''] }])],
    [
      'correctIndex is past the last alternative',
      {
        title: 'Title',
        sections: [
          {
            id: 'sec_1',
            title: 'Section',
            blocks: [{ id: 'q_1', ...buildMultipleChoice({ correctIndex: 3 }) }],
          },
        ],
      },
    ],
  ])('should reject the content when %s', (_name, content) => {
    const result = assessmentContentSchema.safeParse(content);

    expect(result.success).toBe(false);
  });

  it.each([
    [
      'two questions in different sections share an id',
      [
        { id: 'sec_1', questionIds: ['q_1'] },
        { id: 'sec_2', questionIds: ['q_1'] },
      ],
      ['sections', 1, 'blocks', 0, 'id'],
    ],
    [
      'two sections share an id',
      [
        { id: 'sec_1', questionIds: ['q_1'] },
        { id: 'sec_1', questionIds: ['q_2'] },
      ],
      ['sections', 1, 'id'],
    ],
    [
      'a question reuses its section id',
      [{ id: 'x', questionIds: ['x'] }],
      ['sections', 0, 'blocks', 0, 'id'],
    ],
  ])('should report the duplicate id when %s', (_name, sections, path) => {
    const result = assessmentContentSchema.safeParse(buildContent(sections));

    expect(result.success).toBe(false);
    expect(result.error?.issues).toEqual([expect.objectContaining({ code: 'custom', path })]);
  });
});
