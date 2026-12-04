import { getDocumentType } from '../types/registry.js';
import { upgradeDocument } from './document.schema.js';

const assessmentDocumentSchema = getDocumentType('assessment').schemas.document;

const buildDocument = (overrides: Record<string, unknown> = {}) => ({
  schemaVersion: 2,
  content: {
    title: 'Title',
    sections: [
      {
        id: 'sec_1',
        title: 'Section',
        blocks: [
          {
            id: 'q_1',
            kind: 'open_ended',
            statement: 'Statement',
            points: 1,
            expectedAnswer: 'Answer',
            lines: 3,
          },
        ],
      },
    ],
  },
  header: {},
  theme: {},
  ...overrides,
});

describe('assessmentDocumentSchema', () => {
  it('should fill header and theme defaults when they are empty', () => {
    const result = assessmentDocumentSchema.parse(buildDocument());

    expect(result.header.fields.studentName).toBe(true);
    expect(result.theme.numbering).toBe('per_section');
  });

  it('should return the same document when it is parsed twice', () => {
    const first = assessmentDocumentSchema.parse(buildDocument());

    const second = assessmentDocumentSchema.parse(first);

    expect(second).toEqual(first);
  });

  it.each([
    ['the schema version is unknown', { schemaVersion: 3 }],
    ['the content is missing', { content: undefined }],
    ['the header is missing', { header: undefined }],
    ['the theme is missing', { theme: undefined }],
    ['the theme is invalid', { theme: { paperSize: 'A3' } }],
    ['the header is invalid', { header: { logo: 'https://example.com/a.png' } }],
    ['the content has no sections', { content: { title: 'Title', sections: [] } }],
  ])('should reject the document when %s', (_name, overrides) => {
    const result = assessmentDocumentSchema.safeParse(buildDocument(overrides));

    expect(result.success).toBe(false);
  });
});

describe('upgradeDocument', () => {
  const buildV1 = () => ({
    schemaVersion: 1,
    content: {
      title: 'Title',
      sections: [{ id: 'sec_1', title: 'Section', questions: [{ id: 'q_1' }] }],
    },
    header: {},
    theme: {},
  });

  it('should rename questions to blocks and bump the version when the document is v1', () => {
    const raw = buildV1();

    const result = upgradeDocument(raw);

    expect(result).toEqual({
      ...raw,
      schemaVersion: 2,
      content: {
        title: 'Title',
        sections: [{ id: 'sec_1', title: 'Section', blocks: [{ id: 'q_1' }] }],
      },
    });
  });

  it('should not mutate the input when upgrading', () => {
    const raw = buildV1();
    const before = structuredClone(raw);

    upgradeDocument(raw);

    expect(raw).toEqual(before);
  });

  it.each([
    ['a current version document', buildDocument()],
    ['a non-object', 'text'],
    ['an unknown version', { schemaVersion: 7, content: { sections: [] } }],
    ['a v1 document without content', { schemaVersion: 1 }],
    [
      'a v1 document whose sections are not an array',
      { schemaVersion: 1, content: { sections: 'x' } },
    ],
  ])('should return the input untouched when it is %s', (_name, raw) => {
    expect(upgradeDocument(raw)).toBe(raw);
  });

  it('should leave a section untouched when it has no questions key', () => {
    const section = { id: 'sec_1', title: 'Section', blocks: [] };

    const result = upgradeDocument({
      schemaVersion: 1,
      content: { title: 'T', sections: [section, 'not-a-section'] },
    });

    expect(result).toMatchObject({
      content: { sections: [section, 'not-a-section'] },
    });
  });

  it('should produce a document the schema accepts when the v1 one is valid', () => {
    const raw = {
      schemaVersion: 1,
      content: {
        title: 'Title',
        sections: [
          {
            id: 'sec_1',
            title: 'Section',
            questions: [
              { id: 'q_1', kind: 'open_ended', statement: 'S', points: 1, expectedAnswer: 'A' },
            ],
          },
        ],
      },
      header: {},
      theme: {},
    };

    const result = assessmentDocumentSchema.safeParse(upgradeDocument(raw));

    expect(result.success).toBe(true);
  });
});
