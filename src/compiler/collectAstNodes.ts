import * as B from 'fp-ts/lib/boolean.js';
import * as O from 'fp-ts/lib/Option.js';
import * as RA from 'fp-ts/lib/ReadonlyArray.js';
import type * as ts from 'typescript';

export type CollectAstNodesInput = {
  readonly sf: ts.SourceFile;
  readonly root: ts.Node;
};

export type CollectAstNodes = (input: CollectAstNodesInput) => ReadonlyArray<ts.Node>;

type ChunkFrame = {
  readonly nodes: ReadonlyArray<ts.Node>;
  readonly index: number;
  readonly parent: O.Option<ChunkFrame>;
};

type FrameExpandContext = {
  readonly sf: ts.SourceFile;
  readonly frame: ChunkFrame;
};

const advanceFrame = (frame: ChunkFrame): O.Option<ChunkFrame> =>
  B.match(
    () => frame.parent,
    () => O.some({ nodes: frame.nodes, index: frame.index + 1, parent: frame.parent }),
  )(frame.index + 1 < frame.nodes.length);

const pushChildrenFrame =
  (next: O.Option<ChunkFrame>) =>
  (children: ReadonlyArray<ts.Node>): O.Option<ChunkFrame> =>
    B.match(
      () => O.some({ nodes: children, index: 0, parent: next }),
      () => next,
    )(children.length === 0);

const expandNodeInFrame =
  ({ sf, frame }: FrameExpandContext) =>
  (node: ts.Node): readonly [ts.Node, O.Option<ChunkFrame>] => {
    const next = advanceFrame(frame);
    const children = node.getChildren(sf);
    return [node, pushChildrenFrame(next)(children)] as const;
  };

const stepFrame =
  (sf: ts.SourceFile) =>
  (frame: ChunkFrame): O.Option<readonly [ts.Node, O.Option<ChunkFrame>]> =>
    O.map(expandNodeInFrame({ sf, frame }))(RA.lookup(frame.index)(frame.nodes));

const stepStack = (sf: ts.SourceFile) => O.chain(stepFrame(sf));

export const collectAstNodes = (({ sf, root }: CollectAstNodesInput): ReadonlyArray<ts.Node> =>
  RA.unfold(
    O.some<ChunkFrame>({ nodes: [root], index: 0, parent: O.none }),
    stepStack(sf),
  )) satisfies CollectAstNodes;
