import { PromptPresetInputText } from "@/entities/prompt-preset/ui/generation-prompt-preset-chip";
import { AppExpandableText } from "@/shared/ui/app-expandable-text";
import { fn } from "storybook/test";
import { storybookImage } from "@/test-utils/fixtures/storybook-media";
import type { Meta, StoryObj } from "@storybook/nextjs-vite";
import type { GenerationHistoryItem } from "@/entities/generation/model/types";
import { HistoryList } from "@/features/generation-history/ui/history-list";

const historyItems: GenerationHistoryItem[] = [
  {
    id: "hist_001",
    type: "image",
    status: "completed",
    prompt: "A cinematic portrait in dark water with controlled rim lighting.",
    model: "GPT Image 2",
    createdAt: "2026-04-29T12:20:00.000Z",
    resultUrl: storybookImage.url,
    thumbnailUrl: storybookImage.url,
    errorMessage: null,
  },
  {
    id: "hist_002",
    type: "video",
    status: "completed",
    prompt: "A studio camera move around a production crew and soft practical light.",
    model: "Wan 2.2",
    createdAt: "2026-04-29T12:24:00.000Z",
    resultUrl: "/sample-video.mp4",
    thumbnailUrl: "/assets/creative-studio/film-production.jpg",
    errorMessage: null,
  },
  {
    id: "hist_003",
    type: "audio",
    status: "completed",
    prompt: "A warm narration bed with clean studio presence and gentle pacing.",
    model: "Qwen TTS",
    createdAt: "2026-04-29T12:30:00.000Z",
    resultUrl: null,
    thumbnailUrl: null,
    errorMessage: null,
  },
  {
    id: "hist_004",
    type: "image",
    status: "processing",
    prompt: "An abstract mosaic texture study with editorial contrast.",
    model: "GPT Image 2",
    createdAt: "2026-04-29T12:34:00.000Z",
    resultUrl: storybookImage.url,
    thumbnailUrl: storybookImage.url,
    progress: 64,
    errorMessage: null,
  },
  {
    id: "hist_005",
    type: "image",
    status: "failed",
    prompt: "A failed generation item with visible status treatment.",
    model: "Flux",
    createdAt: "2026-04-29T12:38:00.000Z",
    resultUrl: null,
    thumbnailUrl: null,
    errorMessage: "Generation failed",
  },
  {
    id: "hist_006",
    type: "image",
    status: "completed",
    prompt: "A vocalist in a controlled studio setup with neutral background.",
    model: "GPT Image 2",
    createdAt: "2026-04-29T12:42:00.000Z",
    resultUrl: storybookImage.url,
    thumbnailUrl: storybookImage.url,
    errorMessage: null,
  },
];

const meta = {
  title: "Project Design/History/HistoryList",
  component: HistoryList,
  parameters: { nextjs: { appDirectory: false } },
  decorators: [
    (Story) => (
      <div className="min-h-screen bg-background-dark p-8 text-white">
        <Story />
      </div>
    ),
  ],
} satisfies Meta<typeof HistoryList>;

export default meta;

type Story = StoryObj<typeof meta>;

export const Gallery: Story = {
  args: {
    items: historyItems,
  },
};

export const BatchGallery: Story = {
  args: {
    onOpenBatch: fn(),
    items: [
      historyItems[0]!,
      {
        ...historyItems[0]!,
        id: "batch:images",
        resultUrl: null,
        thumbnailUrl: "/assets/cinema/palette-cool-blue.webp",
        batchGroup: { id: "images", total: 220, matchingRuns: 220 },
      },
      { ...historyItems[5]!, resultUrl: "/assets/cinema/palette-warm-gold.webp", thumbnailUrl: "/assets/cinema/palette-warm-gold.webp" },
      {
        ...historyItems[2]!,
        id: "batch:audio",
        batchGroup: { id: "audio", total: 8, matchingRuns: 8 },
      },
    ],
  },
};

export const Loading: Story = {
  args: {
    items: [],
    isLoading: true,
  },
};

export const Empty: Story = {
  args: {
    items: [],
    emptyMessage: "No generation history yet.",
  },
};

export const InputPromptPreset: Story = {
  args: {items:[]},
  render: () => <div className="grid w-full max-w-md gap-6">
    {["개 대신 고양이로", ""].map((text,index)=><section key={index} className="grid gap-3 text-sm">
      <span className="font-semibold">입력 프롬프트{text ? "" : " · 프리셋만 적용"}</span>
      <AppExpandableText textValue={"멀티 카메라 9 그리드 " + text} showMoreLabel="더 보기" showLessLabel="접기" collapsedLines={4}
        className="rounded-xl border border-white/10 bg-black/18 p-4" bodyClassName="text-sm leading-6 text-white/68">
        <PromptPresetInputText preset={{key:"multi-camera-nine-grid",name:"멀티 카메라 9 그리드",builtinKey:"multi-camera-nine-grid",tokenOffset:0}} text={text} />
      </AppExpandableText>
    </section>)}
  </div>
};
